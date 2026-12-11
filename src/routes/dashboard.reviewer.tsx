import { createFileRoute, Link, Outlet, useMatchRoute, useNavigate } from "@tanstack/react-router";
import { bookTypeLabel } from "@/lib/bookTypeApi";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  LogOut,
  User2,
  FileText,
  CalendarDays,
  CheckCircle2,
  Menu,
} from "lucide-react";
import cspLogo from "@/assets/csp-logo.png";
import { portalLogout, getPortalSession, getPortalToken } from "@/lib/auth";
import { ChangePasswordButton } from "@/components/change-password-dialog";
import { initialsFromName, displayNameFromEmail } from "@/lib/proposals";
import { proposalApiFetch } from "@/lib/proposalApi";
import { mapWithConcurrency } from "@/lib/utils";

export const Route = createFileRoute("/dashboard/reviewer")({
  head: () => ({ meta: [{ title: "Reviewer Portal — Your Reviews" }] }),
  component: ReviewerDashboard,
});

type ReviewStatus = "pending" | "in_progress" | "completed";

interface ReviewItem {
  id: string;
  proposalId: string;
  subject: string;
  kind: string;
  title: string;
  subtitle?: string;
  proposedTitle?: string;
  proposedSubtitle?: string;
  authorName: string;
  authorAffiliation: string;
  wordCount: string;
  assignedAt: string;
  completedAt?: string;
  decision?: "accept" | "minor" | "major" | "reject";
  abstract: string;
  status: ReviewStatus;
}

const REVIEWS: ReviewItem[] = [];

type ApiAssignment = {
  reviewer_email: string;
  email?: string;
  name?: string;
  assigned_at?: string;
  peer_reviewer_status?: string;
  display_status?: string;
};

type ApiProposalListItem = {
  ticket_number: string;
  status?: string;
  internal_status?: string;
  submitted_at?: string;
  title?: string;
  subtitle?: string;
  corresponding_author?: string;
  author_name?: string;
  institution?: string;
  subject_area?: string;
  book_type?: string;
  assigned_at?: string;
  current_data?: Record<string, string | undefined>;
  assignments?: ApiAssignment[];
  // Newer list rows name the field assigned_reviewers (email, not reviewer_email).
  assigned_reviewers?: Array<Partial<ApiAssignment>>;
};

type ApiProposalDetail = ApiProposalListItem & {
  current_data: Record<string, string | undefined>;
};

function formatDateShort(iso?: string) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

function isCompletedStatus(s?: string) {
  if (!s) return false;
  const v = s.toLowerCase();
  return (
    v.includes("complete") ||
    v.includes("returned") ||
    v.includes("submitted") ||
    v.includes("done")
  );
}

const REVIEWER_PROFILE = {
  name: "Dr. Anna Hoffmann",
  affiliation: "Freie Universität Berlin",
  expertise: ["Environmental Policy", "Agricultural Economics", "Climate Studies"],
};

const SUBJECT_STYLES: Record<string, string> = {
  "Life Sciences": "bg-emerald-50 text-emerald-700 border-emerald-200",
  "Social Sciences": "bg-sky-50 text-sky-700 border-sky-200",
  Humanities: "bg-amber-50 text-amber-700 border-amber-200",
};

function ReviewerDashboard() {
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  const [userEmail, setUserEmail] = useState<string>("");
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [reviewerName, setReviewerName] = useState<string>("");
  const [assigned, setAssigned] = useState<ReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "pending" | "in_progress" | "completed">("all");

  const isSubmissionDetail = Boolean(
    matchRoute({ to: "/dashboard/reviewer/submission/$id", fuzzy: true }),
  );

  // Only one load runs at a time: the mount, the "back from a submission"
  // effect, focus and visibility all trigger loads, and without this they
  // stacked up into several copies of every request.
  const inFlightRef = useRef<Promise<void> | null>(null);

  const runLoad = useCallback(async (email: string, silent: boolean) => {
      // Show the last list this reviewer loaded straight away, then replace
      // it with fresh data; only show "Loading…" when there's nothing cached.
      const cacheKey = `csp.reviewer-list.${email.toLowerCase()}`;
      const commit = (items: ReviewItem[]) => {
        setAssigned(items);
        try {
          localStorage.setItem(cacheKey, JSON.stringify(items));
        } catch {
          // storage full or blocked: caching is only a convenience
        }
      };
      if (!silent) {
        let cached: ReviewItem[] | null = null;
        try {
          const raw = localStorage.getItem(cacheKey);
          cached = raw ? (JSON.parse(raw) as ReviewItem[]) : null;
        } catch {
          cached = null;
        }
        if (Array.isArray(cached) && cached.length) {
          setAssigned(cached);
          setLoading(false);
        } else {
          setLoading(true);
        }
      }
      setLoadError(null);
      try {
        const token = getPortalToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
        // One role-aware list endpoint: the backend scopes every page to the
        // reviewer from the token, and each row carries what the card needs
        // (title, author, assignment, reviewer-facing status). The plain call
        // with no limit returns only a short first page, so page with
        // limit/offset until `total` is reached.
        const PAGE = 100;
        const MAX_PAGES = 20;
        type ListResult =
          | { ok: true; items: ApiProposalListItem[]; body: Record<string, unknown> }
          | { ok: false; status: number; error?: string };
        const fetchPage = async (qs: string): Promise<ListResult> => {
          const r = await proposalApiFetch(qs, { headers });
          const b = (await r.json().catch(() => ({}))) as Record<string, unknown>;
          if (!r.ok) return { ok: false, status: r.status, error: b.error as string };
          const items =
            (b.proposals as ApiProposalListItem[]) ||
            (Array.isArray(b) ? (b as unknown as ApiProposalListItem[]) : []);
          return { ok: true, items, body: b };
        };
        const listQs = (offset: number, status?: string) =>
          `?limit=${PAGE}&offset=${offset}&sort_order=desc${
            status ? `&status=${encodeURIComponent(status)}` : ""
          }`;
        const fetchAll = async (status?: string): Promise<ListResult> => {
          const first = await fetchPage(listQs(0, status));
          if (!first.ok || first.items.length < PAGE) return first;
          const summary = first.body.status_summary as Record<string, number> | undefined;
          const total = Number(first.body.total ?? summary?.total);
          const items = [...first.items];
          if (Number.isFinite(total) && total > PAGE) {
            const pages = Array.from(
              { length: Math.min(Math.ceil(total / PAGE), MAX_PAGES) - 1 },
              (_, i) => i + 1,
            );
            const rest = await mapWithConcurrency(pages, 6, (pg) => fetchPage(listQs(pg * PAGE, status)));
            for (const r of rest) if (r.ok) items.push(...r.items);
          } else {
            for (let pg = 1; pg < MAX_PAGES; pg += 1) {
              const r = await fetchPage(listQs(pg * PAGE, status));
              if (!r.ok) break;
              items.push(...r.items);
              if (r.items.length < PAGE) break;
            }
          }
          return { ok: true, items, body: first.body };
        };

        // The reviewer's list already covers every status (completed and
        // declined reviews included), so it is the only call: the 15 extra
        // per-status lists only queued up behind it.
        const defaultRes = await fetchAll();
        if (!defaultRes.ok) {
          if (!silent) setLoadError(defaultRes.error || `Failed to load proposals (${defaultRes.status}).`);
          return;
        }
        const merged = new Map<string, ApiProposalListItem>();
        for (const it of defaultRes.items) merged.set(it.ticket_number, it);
        const proposals = Array.from(merged.values());

        // List rows send `assignments` as a single object, details as an
        // array; accept either (and the newer `assigned_reviewers`).
        const assignmentsOf = (p: ApiProposalListItem): ApiAssignment[] => {
          const raw = (p.assigned_reviewers || p.assignments || []) as unknown;
          const arr = (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : []) as Array<
            Partial<ApiAssignment>
          >;
          return arr.map((a) => ({
            ...a,
            reviewer_email: a.reviewer_email || a.email || "",
          }));
        };
        // Safety net only (the server already scoped the list): drop a row
        // when its assignments name reviewers and none is this reviewer.
        const assignedToMe = (p: ApiProposalListItem): boolean => {
          const assigns = assignmentsOf(p);
          if (!assigns.some((a) => a.reviewer_email)) return true;
          return assigns.some((a) => a.reviewer_email.toLowerCase() === email.toLowerCase());
        };
        const mine = proposals.filter(assignedToMe);

        // For reviewers the API returns reviewer-facing status text
        // ("Assigned" / "In Progress" / "Completed") and matching
        // status_summary keys. When it does, the row status is enough and no
        // per-row /review call is needed.
        const summaryKeys = Object.keys(
          (defaultRes.body.status_summary as Record<string, number> | undefined) || {},
        ).map((k) => k.toLowerCase());
        const reviewerStatuses = summaryKeys.some((k) =>
          ["assigned", "in_progress", "completed"].includes(k),
        );
        const statusFromRow = (p: ApiProposalListItem): ReviewStatus | undefined => {
          const myAssign =
            assignmentsOf(p).find((a) => a.reviewer_email.toLowerCase() === email.toLowerCase()) ||
            assignmentsOf(p)[0];
          const texts = [myAssign?.peer_reviewer_status, myAssign?.display_status, p.status]
            .filter(Boolean)
            .map((s) => String(s).toLowerCase());
          if (texts.some((t) => isCompletedStatus(t))) return "completed";
          if (texts.some((t) => t.includes("progress") || t.includes("draft"))) return "in_progress";
          return reviewerStatuses ? "pending" : undefined;
        };

        const toItem = (d: ApiProposalDetail, statusOverride?: ReviewStatus): ReviewItem => {
          const cd = d.current_data || {};
          const assigns = assignmentsOf(d);
          const myAssign =
            assigns.find(
              (a) => a.reviewer_email?.toLowerCase() === email.toLowerCase(),
            ) || assigns[0];
          const status: ReviewStatus =
            statusOverride ||
            (isCompletedStatus(d.internal_status) ? "completed" : statusFromRow(d)) ||
            "pending";
          const wc = cd.word_count || cd.estimated_word_count || "";
          const cdAny = cd as Record<string, string | undefined>;
          const firstLast = [cdAny.author_first_name, cdAny.author_last_name]
            .filter(Boolean)
            .join(" ")
            .trim();
          const authorNameResolved =
            cdAny.corresponding_author_name ||
            cd.author_name ||
            cd.primary_author_name ||
            (firstLast ? firstLast : "") ||
            (d.corresponding_author &&
            !/^(editor|author|co-?editor|contributor)$/i.test(d.corresponding_author.trim())
              ? d.corresponding_author
              : "") ||
            d.author_name ||
            "—";
          const abstractResolved =
            cdAny.short_description ||
            cdAny.detailed_description ||
            cd.overview ||
            cd.abstract ||
            cd.description ||
            cdAny.book_overview ||
            cdAny.synopsis ||
            "";
          return {
            id: d.ticket_number,
            proposalId: d.ticket_number,
            subject: cd.discipline || cd.subject_area || d.subject_area || "General",
            kind: bookTypeLabel(cd.book_type || d.book_type) || cd.proposal_type || "Proposal",
            // List rows often carry no current_data, only top-level fields.
            title: cd.main_title || cdAny.title || d.title || d.ticket_number,
            subtitle: cd.subtitle || cdAny.sub_title || d.subtitle,
            proposedTitle: (() => {
              const raw = (cdAny.proposed_title || cdAny.proposed_book_title || "").trim();
              const orig = (cd.main_title || "").trim();
              return raw && raw !== orig ? raw : undefined;
            })(),
            proposedSubtitle: (() => {
              const raw = (
                cdAny.proposed_subtitle ||
                cdAny.proposed_sub_title ||
                cdAny.proposed_book_subtitle ||
                ""
              ).trim();
              const orig = (cdAny.sub_title || cd.subtitle || "").trim();
              return raw && raw !== orig ? raw : undefined;
            })(),
            authorName: authorNameResolved,
            authorAffiliation: cd.affiliation || cd.institution || d.institution || "—",
            wordCount: wc ? `${wc} words` : "—",
            assignedAt: formatDateShort(myAssign?.assigned_at || d.assigned_at || d.submitted_at),
            completedAt: status === "completed" ? formatDateShort(myAssign?.assigned_at) : undefined,
            abstract: abstractResolved,
            status,
          };
        };

        // Render straight from the list.
        commit(mine.map((p) => toItem(p as ApiProposalDetail)));
        if (!silent) setLoading(false);

        // Per-row calls only where the list row falls short:
        //  - details, when the row has no title at all;
        //  - /review, when the API didn't give reviewer-facing statuses and
        //    the row isn't already completed.
        const needsDetail = (p: ApiProposalListItem) =>
          !p.title && !p.current_data?.main_title && !p.current_data?.title;
        const needsReview = (p: ApiProposalListItem) =>
          !reviewerStatuses && statusFromRow(p) !== "completed";
        const toEnrich = mine.filter((p) => needsDetail(p) || needsReview(p));
        if (toEnrich.length === 0) return;

        const enriched = await mapWithConcurrency(toEnrich, 6, async (p) => {
          const [detail, review] = await Promise.all([
            needsDetail(p)
              ? (async () => {
                  try {
                    const r = await proposalApiFetch(`/${encodeURIComponent(p.ticket_number)}`, {
                      headers,
                    });
                    if (!r.ok) return p as ApiProposalDetail;
                    // Keep list-only fields the detail may not repeat.
                    return { ...p, ...((await r.json()) as ApiProposalDetail) };
                  } catch {
                    return p as ApiProposalDetail;
                  }
                })()
              : Promise.resolve(p as ApiProposalDetail),
            needsReview(p)
              ? (async () => {
                  try {
                    const r = await proposalApiFetch(
                      `/${encodeURIComponent(p.ticket_number)}/review`,
                      { headers },
                    );
                    if (!r.ok) return null; // 404 = no review yet
                    const body = (await r.json()) as {
                      reviews?: Array<{
                        reviewer_email?: string;
                        reviewer_role?: string;
                        is_submitted?: boolean;
                      }>;
                    };
                    const reviews = body.reviews || [];
                    return (
                      reviews.find(
                        (rv) => rv.reviewer_email?.toLowerCase() === email.toLowerCase(),
                      ) ||
                      reviews.find((rv) => rv.reviewer_role === "peer_reviewer") ||
                      null
                    );
                  } catch {
                    return null;
                  }
                })()
              : Promise.resolve(undefined),
          ]);
          const status: ReviewStatus | undefined =
            review === undefined
              ? undefined
              : review?.is_submitted
                ? "completed"
                : review
                  ? "in_progress"
                  : undefined;
          return { ticket: p.ticket_number, item: toItem(detail, status) };
        });

        const byTicket = new Map(enriched.map((e) => [e.ticket, e.item]));
        commit(
          mine.map((p) => byTicket.get(p.ticket_number) || toItem(p as ApiProposalDetail)),
        );
      } catch {
        if (!silent) setLoadError("Network error. Please try again.");
      } finally {
        if (!silent) setLoading(false);
      }
  }, []);

  const loadReviewerProposals = useCallback(
    async (email: string, silent = false) => {
      // A background refresh while a load is running just waits for it.
      if (inFlightRef.current) {
        if (silent) return inFlightRef.current;
        await inFlightRef.current;
      }
      const p = runLoad(email, silent).finally(() => {
        if (inFlightRef.current === p) inFlightRef.current = null;
      });
      inFlightRef.current = p;
      return p;
    },
    [runLoad],
  );

  useEffect(() => {
    try {
      const session = getPortalSession();
      if (!session || session.role !== "reviewer") {
        navigate({ to: "/login" });
        return;
      }
      setUserEmail(session.email);
      void loadReviewerProposals(session.email);
      // Fetch reviewer's display name from API
      (async () => {
        try {
          const token = getPortalToken();
          const res = await proposalApiFetch("/users/peer-reviewers", {
            headers: {
              "Content-Type": "application/json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
          });
          if (!res.ok) return;
          const body = (await res.json()) as {
            peer_reviewers?: Array<{ name?: string; email?: string }>;
          };
          const me = (body.peer_reviewers || []).find(
            (r) => r.email?.toLowerCase() === session.email.toLowerCase(),
          );
          if (me?.name) setReviewerName(me.name);
        } catch {
          // ignore
        }
      })();
    } catch {
      navigate({ to: "/login" });
    }
  }, [navigate, loadReviewerProposals]);

  useEffect(() => {
    if (!userEmail) return;
    const id = window.setInterval(() => {
      void loadReviewerProposals(userEmail, true);
    }, 300000);
    return () => window.clearInterval(id);
  }, [userEmail, loadReviewerProposals]);

  // Refresh when tab/window regains focus or becomes visible (e.g. after
  // returning from the submission detail page once a review is submitted).
  useEffect(() => {
    if (!userEmail) return;
    const refresh = () => void loadReviewerProposals(userEmail, true);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [userEmail, loadReviewerProposals]);

  // Refresh whenever we return to the list view from the submission detail route.
  useEffect(() => {
    if (!userEmail) return;
    if (!isSubmissionDetail) {
      void loadReviewerProposals(userEmail, true);
    }
  }, [isSubmissionDetail, userEmail, loadReviewerProposals]);

  const onLogout = async () => {
    await portalLogout();
    navigate({ to: "/login" });
  };

  const displayName =
    reviewerName || (userEmail ? displayNameFromEmail(userEmail) : REVIEWER_PROFILE.name);

  const allReviews = [...assigned, ...REVIEWS];
  const assignedCount = allReviews.length;
  const pending = allReviews.filter((r) => r.status === "pending").length;
  const inProgress = allReviews.filter((r) => r.status === "in_progress").length;
  const completed = allReviews.filter((r) => r.status === "completed").length;

  const pendingItems = allReviews.filter((r) => r.status === "pending");
  const inProgressItems = allReviews.filter((r) => r.status === "in_progress");
  const completedItems = allReviews.filter((r) => r.status === "completed");

  if (isSubmissionDetail) {
    return <Outlet />;
  }

  return (
    <div className="min-h-screen bg-[#F9F7F2] font-sans text-stone-800">
      {/* Top bar */}
      <header className="bg-white">
        <div className="mx-auto max-w-7xl px-4 py-4 sm:px-8">
        <div className="flex items-center justify-between gap-3 sm:flex-wrap sm:gap-x-4 sm:gap-y-2">
          <div className="flex items-center gap-3">
            <Link to="/login" className="flex items-center gap-3">
              <img src={cspLogo} alt="CSP" width={32} height={32} />
              <span className="font-serif text-base font-bold leading-none text-[#2C1A0E]">
                Cambridge Scholars Publishing
              </span>
            </Link>
            <span className="mx-1 hidden text-stone-300 sm:inline">|</span>
            <span className="hidden font-sans text-sm font-medium text-sky-600 sm:inline">
              Reviewer Portal
            </span>
          </div>
          {/* Desktop: full account row */}
          <div className="hidden items-center gap-3 sm:flex">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-sky-100 font-sans text-xs font-semibold text-sky-700">
              {initialsFromName(displayName)}
            </div>
            <span className="font-sans text-sm text-[#2C1A0E]">
              {displayName}
            </span>
            <span className="text-stone-300">|</span>
            <ChangePasswordButton
              triggerClassName="inline-flex items-center gap-1.5 font-sans text-sm text-[#7A6A5A] hover:text-stone-900 transition-colors"
            />
            <span className="text-stone-300">|</span>
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 font-sans text-sm text-[#7A6A5A] hover:text-stone-900 transition-colors"
            >
              <LogOut className="h-4 w-4" />
              Logout
            </button>
          </div>

          {/* Mobile: collapse account actions behind a menu button */}
          <div className="relative sm:hidden">
            <button
              type="button"
              onClick={() => setUserMenuOpen((v) => !v)}
              aria-label="Account menu"
              aria-expanded={userMenuOpen}
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-stone-200 text-[#2C1A0E] hover:bg-stone-50"
            >
              <Menu className="h-5 w-5" />
            </button>
            {userMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setUserMenuOpen(false)}
                  aria-hidden="true"
                />
                <div className="absolute right-0 top-full z-50 mt-2 w-60 rounded-xl border border-stone-200 bg-white p-3 shadow-lg">
                  <div className="flex items-center gap-2 px-1 pb-2">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sky-100 font-sans text-xs font-semibold text-sky-700">
                      {initialsFromName(displayName)}
                    </div>
                    <span className="font-sans text-sm text-[#2C1A0E]">{displayName}</span>
                  </div>
                  <div className="border-t border-stone-100 pt-2" onClick={() => setUserMenuOpen(false)}>
                    <ChangePasswordButton
                      triggerClassName="flex w-full items-center gap-1.5 rounded-lg px-2 py-2 font-sans text-sm text-[#7A6A5A] hover:bg-stone-50 hover:text-stone-900"
                    />
                    <button
                      type="button"
                      onClick={onLogout}
                      className="mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-2 font-sans text-sm text-[#7A6A5A] hover:bg-stone-50 hover:text-stone-900"
                    >
                      <LogOut className="h-4 w-4" />
                      Logout
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
        {/* Mobile-only second line: portal name */}
        <div className="mt-1 sm:hidden">
          <span className="font-sans text-sm font-medium text-sky-600">Reviewer Portal</span>
        </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
        {/* Heading */}
        <div className="mb-8">
          <h1 className="font-serif text-3xl font-bold tracking-tight text-[#2C1A0E]">
            Your Reviews
          </h1>
        </div>

        {loadError && (
          <div className="mb-6 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 font-sans text-sm text-rose-700">
            {loadError}
          </div>
        )}

        {/* Stat cards */}
        <div className="mb-10 grid grid-cols-2 gap-5 sm:grid-cols-4">
          <StatCard
            label="Assigned"
            value={assignedCount}
            tone="sky"
            active={filter === "all"}
            onClick={() => setFilter("all")}
          />
          <StatCard
            label="Pending"
            value={pending}
            tone="amber"
            active={filter === "pending"}
            onClick={() => setFilter((f) => (f === "pending" ? "all" : "pending"))}
          />
          <StatCard
            label="In Progress"
            value={inProgress}
            tone="indigo"
            active={filter === "in_progress"}
            onClick={() => setFilter((f) => (f === "in_progress" ? "all" : "in_progress"))}
          />
          <StatCard
            label="Completed"
            value={completed}
            tone="green"
            active={filter === "completed"}
            onClick={() => setFilter((f) => (f === "completed" ? "all" : "completed"))}
          />
        </div>

        {/* Awaiting Your Review */}
        {(filter === "all" || filter === "pending") && (
        <section className="mb-10">
          <h2 className="mb-4 flex items-center gap-2 font-serif text-lg font-bold text-[#2C1A0E]">
            <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
            Awaiting Your Review
          </h2>

          {loading ? (
            <EmptyState text="Loading your assignments…" />
          ) : pendingItems.length === 0 ? (
            <EmptyState text="No reviews awaiting your attention." />
          ) : (
            <ul className="space-y-4">
              {pendingItems.map((r) => (
              <ReviewCard
                key={r.id}
                item={r}
                ctaLabel="Start Review"
                ctaTone="sky"
                onCta={() =>
                  navigate({
                    to: "/dashboard/reviewer/submission/$id",
                    params: { id: r.proposalId || r.id },
                  })
                }
              />
              ))}
            </ul>
          )}
        </section>
        )}

        {/* In Progress */}
        {(filter === "all" || filter === "in_progress") && (
        <section className="mb-10">
          <h2 className="mb-4 flex items-center gap-2 font-serif text-lg font-bold text-[#2C1A0E]">
            <span className="h-2.5 w-2.5 rounded-full bg-indigo-500" />
            In Progress
          </h2>

          {loading ? (
            <EmptyState text="Loading your assignments…" />
          ) : inProgressItems.length === 0 ? (
            <EmptyState text="No reviews in progress." />
          ) : (
            <ul className="space-y-4">
              {inProgressItems.map((r) => (
                <ReviewCard
                  key={r.id}
                  item={r}
                  ctaLabel="Continue Review"
                  ctaTone="indigo"
                  onCta={() =>
                    navigate({
                      to: "/dashboard/reviewer/submission/$id",
                      params: { id: r.proposalId || r.id },
                    })
                  }
                />
              ))}
            </ul>
          )}
        </section>
        )}

        {/* Completed */}
        {(filter === "all" || filter === "completed") && (
        <section>
          <h2 className="mb-4 flex items-center gap-2 font-serif text-lg font-bold text-[#2C1A0E]">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
            Completed Reviews
          </h2>

          {completedItems.length === 0 ? (
            <EmptyState text="You haven't completed any reviews yet." />
          ) : (
            <ul className="space-y-4">
              {completedItems.map((r) => (
                <ReviewCard
                  key={r.id}
                  item={r}
                  ctaLabel="View Review"
                  ctaTone="muted"
                onCta={() =>
                  navigate({
                    to: "/dashboard/reviewer/submission/$id",
                    params: { id: r.proposalId || r.id },
                  })
                }
                />
              ))}
            </ul>
          )}
        </section>
        )}
      </main>
    </div>
  );
}

function StatCard({
  label,
  value,
  tone,
  active,
  onClick,
}: {
  label: string;
  value: number;
  tone: "sky" | "amber" | "green" | "indigo";
  active?: boolean;
  onClick?: () => void;
}) {
  const tones: Record<
    "sky" | "amber" | "green" | "indigo",
    { wrap: string; value: string; label: string }
  > = {
    sky: {
      wrap: "bg-sky-50 border border-sky-200",
      value: "text-sky-700",
      label: "text-sky-700",
    },
    amber: {
      wrap: "bg-amber-50 border border-amber-200",
      value: "text-amber-700",
      label: "text-amber-700",
    },
    green: {
      wrap: "bg-emerald-50 border border-emerald-200",
      value: "text-emerald-700",
      label: "text-emerald-700",
    },
    indigo: {
      wrap: "bg-indigo-50 border border-indigo-200",
      value: "text-indigo-700",
      label: "text-indigo-700",
    },
  };
  const t = tones[tone];
  const ringClass = active ? "ring-2 ring-offset-2 ring-stone-400" : "";
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-xl p-5 text-center transition-all hover:shadow-md hover:-translate-y-0.5 ${t.wrap} ${ringClass}`}
    >
      <div className={`font-serif text-3xl font-bold leading-none ${t.value}`}>
        {value}
      </div>
      <div className={`mt-1 font-sans text-xs font-medium ${t.label}`}>{label}</div>
    </button>
  );
}

function ReviewCard({
  item,
  ctaLabel,
  ctaTone,
  onCta,
}: {
  item: ReviewItem;
  ctaLabel: string;
  ctaTone: "sky" | "muted" | "indigo";
  onCta?: () => void;
}) {
  const subjectClass =
    SUBJECT_STYLES[item.subject] ??
    "bg-stone-50 text-stone-700 border-stone-200";

  const ctaClass =
    ctaTone === "sky"
      ? "bg-sky-600 text-white hover:bg-sky-700"
      : ctaTone === "indigo"
        ? "bg-indigo-600 text-white hover:bg-indigo-700"
        : "bg-white text-stone-700 ring-1 ring-stone-300 hover:bg-stone-50";

  return (
    <li className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center rounded-full border px-2 py-0.5 font-sans text-xs font-medium ${subjectClass}`}
          >
            {item.subject}
          </span>
          <span className="font-sans text-xs text-[#7A6A5A]">{item.kind}</span>
        </div>
        <button
          type="button"
          onClick={onCta}
          className={`inline-flex shrink-0 items-center gap-2 rounded-full px-4 py-2.5 font-sans text-sm font-medium transition-colors ${ctaClass}`}
        >
          {ctaTone === "muted" && <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
          {ctaLabel}
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>

      {item.proposedTitle && (
        <p className="mt-3 font-sans text-[10px] font-semibold uppercase tracking-wider text-[#7A6A5A]">
          Proposed Title:{" "}
          <span className="font-serif text-sm font-normal normal-case tracking-normal text-[#2C1A0E]">
            {item.proposedTitle}
            {item.proposedSubtitle ? `: ${item.proposedSubtitle}` : ""}
          </span>
        </p>
      )}
      <h3 className={`${item.proposedTitle ? "mt-1" : "mt-3"} font-serif text-base font-bold leading-snug text-[#2C1A0E]`}>
        {item.title}
      </h3>
      {item.subtitle && (
        <p className="mt-0.5 font-sans text-xs text-[#7A6A5A]">{item.subtitle}</p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 font-sans text-xs text-[#7A6A5A]">
        <span className="inline-flex items-center gap-1">
          <User2 className="h-3.5 w-3.5 text-[#7A6A5A]" />
          {item.authorName}, {item.authorAffiliation}
        </span>
        <span className="inline-flex items-center gap-1">
          <FileText className="h-3.5 w-3.5 text-[#7A6A5A]" />
          {item.wordCount}
        </span>
        <span className="inline-flex items-center gap-1">
          <CalendarDays className="h-3.5 w-3.5 text-[#7A6A5A]" />
          {item.status === "completed" && item.completedAt
            ? `Completed ${item.completedAt}`
            : `Assigned ${item.assignedAt}`}
        </span>
      </div>

      {item.abstract && (
        <p className="mt-3 font-sans text-xs leading-relaxed text-[#7A6A5A] line-clamp-2">
          {item.abstract}
        </p>
      )}
    </li>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="rounded-2xl border border-dashed border-stone-300 bg-white/50 px-6 py-10 text-center font-sans text-sm text-stone-500">
      {text}
    </div>
  );
}
