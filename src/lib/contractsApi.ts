import { proposalApiFetch } from "./proposalApi";
import { getPortalToken } from "./auth";

export type ContractDetail = {
  id: number;
  contract_version?: number;
  contract_type?: "author" | "editor";
  status?: string;
  docusign_envelope_id?: string;
  docusign_status?: string;
  docusign_signing_url?: string;
  docusign_view_url?: string;
  docusign_sent_at?: string;
  docusign_completed_at?: string | null;
  docusign_declined_at?: string | null;
  docusign_decline_reason?: string | null;
  docusign_expires_at?: string;
  recipient_email?: string;
  recipient_name?: string;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
  addendum?: string;
  notes?: string;
  note_to_author?: string;
  author_note?: string;
  message_to_author?: string;
  title?: string;
  subtitle?: string;
  language?: string;
  author_copies?: string | number;
  if_two_author_copies?: string | number;
  if_three_or_four_author_copies?: string | number;
  copies_sold_revenue?: string | number;
  secondary_rights_revenue?: string | number;
  publishing_agreement?: string;
  publishing_agreement_signed?: boolean;
  stages?: {
    publishing_agreement?: ContractStageInfo;
    author_contract?: ContractStageInfo;
  };
};

export type ContractQueryEntry = {
  id: number;
  type: "query" | "response";
  category?: string;
  text: string;
  raised_by?: string;
  raised_by_name?: string;
  raised_by_role?: string;
  parent_query_id?: number | null;
  created_at: string;
};

export type QueryThreadResponse = {
  status?: string;
  ticket_number?: string;
  proposal_status?: string;
  total?: number;
  queries?: ContractQueryEntry[];
};

// The app keys stage 2 as "author_contract", but the backend keys it by
// contract type ("editor_contract" for editor contracts) and expects that
// key back in ?stage=. Remember the real key per ticket when a contract is
// loaded so stage requests send what the backend knows.
const stage2KeyByTicket = new Map<string, string>();

function rememberStage2Key(ticket: string, stages: Record<string, unknown> | undefined) {
  if (!stages || typeof stages !== "object") return;
  if (stages.editor_contract && !stages.author_contract) {
    stage2KeyByTicket.set(ticket, "editor_contract");
  } else if (stages.author_contract) {
    stage2KeyByTicket.set(ticket, "author_contract");
  }
}

function apiStage(ticket: string, stage?: string): string | undefined {
  if (stage === "author_contract") return stage2KeyByTicket.get(ticket) || stage;
  return stage;
}

function rememberFromBody(ticket: string, body: Record<string, unknown>) {
  const data = body.data as Record<string, unknown> | undefined;
  const versions = (body.versions || data?.versions) as unknown;
  if (Array.isArray(versions)) {
    const latest = [...(versions as Record<string, unknown>[])].sort(
      (a, b) => ((b.contract_version as number) || 0) - ((a.contract_version as number) || 0),
    )[0];
    rememberStage2Key(ticket, latest?.stages as Record<string, unknown> | undefined);
    return;
  }
  for (const inner of [body, body.contract, data, data?.contract]) {
    if (!inner || typeof inner !== "object") continue;
    const o = inner as Record<string, unknown>;
    if (o.stages) return rememberStage2Key(ticket, o.stages as Record<string, unknown>);
    if (o.author_contract || o.editor_contract) return rememberStage2Key(ticket, o);
  }
}

function authHeaders(): HeadersInit {
  const token = getPortalToken();
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/**
 * Normalise a `versions[]` entry (newer API shape) into a ContractDetail.
 */
function fromVersionEntry(v: Record<string, unknown>): ContractDetail {
  const stages = (v.stages || {}) as Record<string, Record<string, unknown>>;
  const pa = stages.publishing_agreement;
  // Stage 2 is keyed by contract type on the backend — "author_contract"
  // for author contracts, "editor_contract" for editor contracts. Normalize
  // to "author_contract" below so the rest of the app only needs one key.
  const ac = stages.author_contract || stages.editor_contract;
  // Overall status: the furthest stage that exists drives the summary.
  const primary = (ac || pa || {}) as Record<string, unknown>;
  return {
    ...(v as ContractDetail),
    id: (primary.id as number) ?? (v.id as number) ?? 0,
    contract_version: (v.contract_version as number) ?? (primary.contract_version as number),
    contract_type:
      (v.contract_type as ContractDetail["contract_type"]) ??
      (primary.contract_type as ContractDetail["contract_type"]),
    status: (v.status as string) ?? (primary.status as string),
    docusign_envelope_id: primary.docusign_envelope_id as string | undefined,
    docusign_status: primary.docusign_status as string | undefined,
    docusign_signing_url: primary.docusign_signing_url as string | undefined,
    docusign_sent_at: (primary.docusign_sent_at ?? primary.created_at) as string | undefined,
    docusign_completed_at: primary.docusign_completed_at as string | null | undefined,
    docusign_declined_at: primary.docusign_declined_at as string | null | undefined,
    docusign_decline_reason: primary.docusign_decline_reason as string | null | undefined,
    docusign_expires_at: primary.docusign_expires_at as string | undefined,
    recipient_email: primary.recipient_email as string | undefined,
    recipient_name: primary.recipient_name as string | undefined,
    created_at: (v.created_at ?? primary.created_at) as string | undefined,
    // Sent as addendum_text; the API returns it on the stage and in
    // contract_data. Exposed as `addendum`, which the pages read.
    addendum:
      ((primary.addendum_text ??
        (primary.contract_data as Record<string, unknown> | undefined)?.addendum_text ??
        v.addendum_text ??
        v.addendum) as string | null | undefined) || undefined,
    publishing_agreement_signed:
      (v.publishing_agreement_signed as boolean | undefined) ??
      (pa ? String(pa.status).toLowerCase() === "signed" : undefined),
    stages:
      pa || ac
        ? ({
            publishing_agreement: pa,
            author_contract: ac,
          } as ContractDetail["stages"])
        : undefined,
  };
}

function extractVersions(body: Record<string, unknown>): ContractDetail[] {
  const raw = (body.versions ||
    (body.data as Record<string, unknown> | undefined)?.versions) as unknown;
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .map(fromVersionEntry)
    .sort((a, b) => (b.contract_version || 0) - (a.contract_version || 0));
}

// getContract and getTwoStageContract read the same GET /contract and are
// usually called together; share one in-flight request between them so each
// refresh sends a single call instead of two identical ones.
const contractBodyInFlight = new Map<string, Promise<Record<string, unknown> | null>>();

function fetchContractBody(ticket: string): Promise<Record<string, unknown> | null> {
  const existing = contractBodyInFlight.get(ticket);
  if (existing) return existing;
  const p = (async () => {
    const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract`, {
      headers: authHeaders(),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    rememberFromBody(ticket, body);
    return body;
  })().finally(() => {
    contractBodyInFlight.delete(ticket);
  });
  contractBodyInFlight.set(ticket, p);
  return p;
}

export async function getContract(ticket: string): Promise<ContractDetail[]> {
  const body = await fetchContractBody(ticket);
  if (!body) return [];
  const versions = extractVersions(body);
  if (versions.length) return versions;
  // Older shapes: surface addendum_text as `addendum` like the versions path.
  const withAddendum = (c: ContractDetail): ContractDetail => {
    const raw = c as ContractDetail & {
      addendum_text?: string | null;
      contract_data?: { addendum_text?: string | null };
    };
    return {
      ...c,
      addendum: c.addendum || raw.addendum_text || raw.contract_data?.addendum_text || undefined,
    };
  };
  if (Array.isArray(body.contracts)) return (body.contracts as ContractDetail[]).map(withAddendum);
  if (body.contract && typeof body.contract === "object") {
    return [withAddendum(body.contract as ContractDetail)];
  }
  // Newer two-stage payloads return the contract fields at the top level
  // (no `contract` / `contracts` wrapper). Treat that as a single contract.
  const inner = (body.data && typeof body.data === "object" ? body.data : body) as Record<
    string,
    unknown
  >;
  if (
    inner.stages ||
    inner.publishing_agreement ||
    inner.author_contract ||
    inner.contract_version ||
    inner.docusign_envelope_id ||
    inner.contract_type
  ) {
    // contract_type lives on the stage in this shape, not at the top level;
    // without it editor contracts read as author contracts ("Monograph").
    const stages = (inner.stages || {}) as Record<string, Record<string, unknown> | undefined>;
    const stage2 = stages.author_contract || stages.editor_contract;
    const contract_type = ((inner.contract_type as string | undefined) ||
      (stage2?.contract_type as string | undefined) ||
      (stages.editor_contract ? "editor" : undefined) ||
      (stages.publishing_agreement?.contract_type as string | undefined)) as
      | ContractDetail["contract_type"]
      | undefined;
    const normalized = {
      ...(inner as ContractDetail),
      ...(contract_type ? { contract_type } : {}),
      ...(inner.stages
        ? {
            stages: {
              publishing_agreement: stages.publishing_agreement,
              author_contract: stage2,
            } as ContractDetail["stages"],
          }
        : {}),
    };
    return [withAddendum(normalized)];
  }
  return [];
}


export async function getQueries(ticket: string): Promise<QueryThreadResponse> {
  const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract/queries`, {
    headers: authHeaders(),
  });
  if (!res.ok) return { queries: [] };
  return (await res.json().catch(() => ({}))) as QueryThreadResponse;
}

export async function raiseQuery(
  ticket: string,
  query_text: string,
  category: string = "contract",
  stage?: string,
) {
  const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract/query`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      query_text,
      category,
      ...(stage ? { stage: apiStage(ticket, stage) } : {}),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error((body.error as string) || `Failed (${res.status})`);
  return body;
}

export async function respondQuery(ticket: string, query_id: number, response_text: string) {
  const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract/query/respond`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ query_id, response_text }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error((body.error as string) || `Failed (${res.status})`);
  return body;
}

export async function voidContract(ticket: string, reason: string) {
  const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract/void`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ reason }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error((body.error as string) || `Failed (${res.status})`);
  return body;
}

export async function declineContract(ticket: string, reason: string) {
  const res = await proposalApiFetch(`/${encodeURIComponent(ticket)}/contract/decline`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ reason }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error((body.error as string) || `Failed (${res.status})`);
  return body;
}

export async function getSigningUrl(ticket: string, stage?: string): Promise<string> {
  const s = apiStage(ticket, stage);
  const qs = s ? `?stage=${encodeURIComponent(s)}` : "";
  const res = await proposalApiFetch(
    `/${encodeURIComponent(ticket)}/contract/signing-url${qs}`,
    { headers: authHeaders() },
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 403 && body.locked) {
      throw new Error("Please sign the Publishing Agreement above first.");
    }
    throw new Error((body.error as string) || `Failed (${res.status})`);
  }
  return (body.signing_url as string) || "";
}

export type CoSignerUrlResult = {
  name?: string;
  email: string;
  signing_url: string;
  expires_at?: string;
};

/**
 * Co-signer links expire ~5 minutes after issuance, so this always fetches a
 * fresh one rather than reusing a stored URL.
 */
export async function getCoSignerUrl(ticket: string, email: string): Promise<CoSignerUrlResult> {
  const res = await proposalApiFetch(
    `/${encodeURIComponent(ticket)}/contract/co-signer-url?email=${encodeURIComponent(email)}`,
    { headers: authHeaders() },
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error((body.error as string) || `Failed to get signing link (${res.status}).`);
  // Tolerate the fields being nested under `data` in case the backend wraps
  // the response, and a couple of alternate key names for the URL itself.
  const inner = (body.data && typeof body.data === "object" ? body.data : body) as Record<
    string,
    unknown
  >;
  const signingUrl =
    (inner.signing_url as string) ||
    (inner.url as string) ||
    (inner.signingUrl as string) ||
    "";
  if (!signingUrl) {
    throw new Error("No signing link was returned. Please try again.");
  }
  return {
    name: inner.name as string | undefined,
    email: (inner.email as string) || email,
    signing_url: signingUrl,
    expires_at: inner.expires_at as string | undefined,
  };
}

export type CoSignerUrl = {
  name?: string;
  email: string;
  url?: string;
};

export type ContractStageInfo = {
  id?: number;
  contract_version?: number;
  contract_type?: string;
  contract_stage?: string;
  status?: string;
  locked?: boolean;
  docusign_status?: string;
  docusign_sent_at?: string;
  docusign_completed_at?: string | null;
  docusign_declined_at?: string | null;
  docusign_expires_at?: string;
  docusign_signed_at?: string;
  recipient_name?: string;
  recipient_email?: string;
  created_at?: string;
  // Author-facing shape: co-signer links live directly on the stage.
  co_signer_urls?: CoSignerUrl[];
  // Admin/DR-facing shape: the same data nested under contract_data.
  contract_data?: {
    co_signer_urls?: CoSignerUrl[];
    [key: string]: unknown;
  };
};

export type TwoStageContract = {
  contract_version?: number;
  publishing_agreement_signed?: boolean;
  stages?: {
    publishing_agreement?: ContractStageInfo;
    author_contract?: ContractStageInfo;
  };
};

/**
 * Fetch the two-stage contract shape (Publishing Agreement + Author/Editor
 * Contract). Returns null when the backend still returns the legacy single
 * contract shape.
 */
export async function getTwoStageContract(ticket: string): Promise<TwoStageContract | null> {
  const body = await fetchContractBody(ticket);
  if (!body) return null;
  const versions = extractVersions(body);
  if (versions.length) {
    const latest = versions[0];
    return {
      contract_version: latest.contract_version,
      publishing_agreement_signed: latest.publishing_agreement_signed,
      stages: latest.stages,
    };
  }
  // Tolerate several wrapper shapes: top-level, `contract`, `data`, or
  // `data.contract`.
  const candidates = [
    body,
    body.contract,
    body.data,
    (body.data as Record<string, unknown> | undefined)?.contract,
  ].filter((v): v is Record<string, unknown> => !!v && typeof v === "object");
  for (const inner of candidates) {
    let stages = inner.stages as Record<string, unknown> | undefined;
    // Some payloads expose the two stages directly without a `stages` wrapper.
    if (
      (!stages || typeof stages !== "object") &&
      (inner.publishing_agreement || inner.author_contract || inner.editor_contract)
    ) {
      stages = {
        publishing_agreement: inner.publishing_agreement,
        author_contract: inner.author_contract || inner.editor_contract,
      };
    }
    if (stages && typeof stages === "object") {
      // Stage 2 is keyed by contract type on the backend —
      // "author_contract" for author contracts, "editor_contract" for
      // editor contracts. Normalize to "author_contract" so the rest of
      // the app only needs one key.
      const normalizedStages: TwoStageContract["stages"] = {
        publishing_agreement: stages.publishing_agreement as ContractStageInfo | undefined,
        author_contract: (stages.author_contract || stages.editor_contract) as
          | ContractStageInfo
          | undefined,
      };
      return {
        contract_version: inner.contract_version as number | undefined,
        publishing_agreement_signed: inner.publishing_agreement_signed as boolean | undefined,
        stages: normalizedStages,
      };
    }
  }
  return null;
}

/**
 * Fetches a contract PDF as a blob URL. `stage` ("publishing_agreement" /
 * "author_contract") picks one document of a two-stage contract, the same
 * way /contract/signing-url takes it; omit it for the default document.
 */
export async function fetchContractPdfBlob(ticket: string, stage?: string): Promise<string> {
  const fetchDoc = (s?: string) =>
    proposalApiFetch(
      `/${encodeURIComponent(ticket)}/contract/document${s ? `?stage=${encodeURIComponent(s)}` : ""}`,
      { headers: authHeaders() },
    );
  const s = apiStage(ticket, stage);
  let res = await fetchDoc(s);
  // Stage 2 key not known yet (contract not loaded through this module):
  // an editor contract 404s as "author_contract", so try its own key.
  if (res.status === 404 && s === "author_contract") {
    const retry = await fetchDoc("editor_contract");
    if (retry.ok) {
      stage2KeyByTicket.set(ticket, "editor_contract");
      res = retry;
    }
  }
  if (!res.ok) throw new Error(`Failed to fetch PDF (${res.status})`);
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
