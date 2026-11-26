import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { fetchContractPdfBlob } from "@/lib/contractsApi";

export type ContractDocumentRef = {
  /** Which document of a two-stage contract; default document if omitted. */
  stage?: string;
  title: string;
};

/** Loads one contract PDF and shows it in an iframe. */
function PdfPane({ ticket, stage, title }: { ticket: string; stage?: string; title: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let blobUrl: string | null = null;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const u = await fetchContractPdfBlob(ticket, stage);
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        blobUrl = u;
        setUrl(u);
      } catch (e) {
        if (!cancelled) setError((e as Error).message || "Failed to load document.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      setUrl(null);
    };
  }, [ticket, stage]);

  return (
    // Absolutely fills its (relative) slot so the iframe always gets the
    // pane's full height — h-full alone collapsed inside flex/grid parents.
    <div className="absolute inset-0 flex flex-col bg-stone-100">
      {loading && (
        <div className="flex flex-1 items-center justify-center font-sans text-sm text-stone-500">
          Loading {title}…
        </div>
      )}
      {error && (
        <div className="flex flex-1 items-center justify-center px-4 text-center font-sans text-sm text-rose-700">
          {error}
        </div>
      )}
      {url && !loading && !error && (
        <iframe title={title} src={url} className="h-full w-full flex-1 border-0" />
      )}
    </div>
  );
}

/**
 * Shows one or more contract documents. With several (e.g. Publishing
 * Agreement + Contract, which cross-reference each other) they appear side
 * by side on wide screens and stacked on narrow ones.
 */
export function ContractDocumentsModal({
  ticket,
  open,
  onClose,
  documents,
  title,
}: {
  ticket: string;
  open: boolean;
  onClose: () => void;
  documents: ContractDocumentRef[];
  title?: string;
}) {
  if (!open || documents.length === 0) return null;
  const multi = documents.length > 1;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        className={`flex h-[90vh] w-full flex-col overflow-hidden rounded-2xl bg-white shadow-2xl ${
          multi ? "max-w-[96rem]" : "max-w-5xl"
        }`}
      >
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-3">
          <h2 className="font-serif text-lg font-bold text-stone-900">
            {title || documents.map((d) => d.title).join(" + ")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-full p-1.5 text-stone-500 hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div
          className={`min-h-0 flex-1 ${
            multi
              ? "grid grid-cols-1 grid-rows-2 divide-y divide-stone-200 lg:grid-cols-2 lg:grid-rows-1 lg:divide-x lg:divide-y-0"
              : "flex flex-col"
          }`}
        >
          {documents.map((d) => (
            <div
              key={d.stage || d.title}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {multi && (
                <p className="shrink-0 border-b border-stone-200 bg-white px-4 py-2 font-sans text-sm font-semibold text-stone-800">
                  {d.title}
                </p>
              )}
              <div className="relative min-h-0 flex-1">
                <PdfPane ticket={ticket} stage={d.stage} title={d.title} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Single-document viewer (kept for existing callers). */
export function ContractPdfModal({
  ticket,
  open,
  onClose,
  stage,
  title = "Contract Document",
}: {
  ticket: string;
  open: boolean;
  onClose: () => void;
  stage?: string;
  title?: string;
}) {
  return (
    <ContractDocumentsModal
      ticket={ticket}
      open={open}
      onClose={onClose}
      documents={[{ stage, title }]}
      title={title}
    />
  );
}
