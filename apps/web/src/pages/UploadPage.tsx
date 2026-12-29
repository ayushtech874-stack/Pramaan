import { useState, type ChangeEvent, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { apiFetch } from "../lib/auth";

interface UploadSuccess {
  id: string;
  status: string;
  blurWarning: boolean;
  pages: number;
}

export function UploadPage() {
  const [files, setFiles] = useState<File[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicateInfo, setDuplicateInfo] = useState<{
    existingBillId: string;
    message: string;
  } | null>(null);
  const [uploaded, setUploaded] = useState<UploadSuccess | null>(null);

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files ?? []);
    setFiles(selected);
    setError(null);
    setDuplicateInfo(null);
    setUploaded(null);
  }

  async function submitUpload(confirmDuplicate: boolean) {
    if (files.length === 0) {
      setError("Please select a JPG, PNG, or PDF bill.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const form = new FormData();
      for (const f of files) {
        form.append("files", f);
      }
      if (confirmDuplicate) {
        form.append("confirmDuplicate", "true");
      }

      const res = await apiFetch("/v1/bills", {
        method: "POST",
        body: form,
      });
      const data = (await res.json()) as {
        bill?: UploadSuccess;
        error?: string;
        message?: string;
        existingBillId?: string;
      };

      if (res.status === 409 && data.error === "DUPLICATE_FILE") {
        setDuplicateInfo({
          existingBillId: data.existingBillId ?? "",
          message:
            data.message ??
            "This exact file was already uploaded. Cancel or keep anyway?",
        });
        return;
      }

      if (!res.ok) {
        setError(data.message ?? data.error ?? "Upload failed");
        return;
      }

      setDuplicateInfo(null);
      setUploaded(data.bill ?? null);
      setFiles([]);
    } catch {
      setError("Network error while uploading.");
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitUpload(false);
  }

  function handleCancelDuplicate() {
    setDuplicateInfo(null);
    setFiles([]);
  }

  const totalMb = (
    files.reduce((acc, f) => acc + f.size, 0) /
    (1024 * 1024)
  ).toFixed(2);

  return (
    <div className="mx-auto max-w-lg space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Upload a bill</h1>
        <p className="mt-1 text-sm text-gray-600">
          JPG, PNG, or PDF · up to 5 pages and 10 MB total
        </p>
      </div>

      {uploaded && (
        <div className="space-y-3 rounded-xl border border-green-300 bg-green-50 p-4">
          <div className="flex items-center gap-2 font-semibold text-green-900">
            <span aria-hidden="true">✅</span>
            <span>Bill uploaded ({uploaded.pages} page{uploaded.pages > 1 ? "s" : ""})</span>
          </div>
          {uploaded.blurWarning && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              <span aria-hidden="true">⚠️</span>
              <span>
                This photo looks blurry. You can still continue, or take a clearer photo.
              </span>
            </div>
          )}
          <Link
            to="/"
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-green-900 px-4 py-2 text-sm font-semibold text-white"
          >
            <span>View bills list</span>
          </Link>
        </div>
      )}

      {duplicateInfo && (
        <div
          role="alert"
          className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950"
        >
          <div className="flex items-start gap-2 font-semibold">
            <span aria-hidden="true">⚠️</span>
            <span>Identical file already uploaded</span>
          </div>
          <p className="text-sm">{duplicateInfo.message}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleCancelDuplicate}
              className="min-h-[44px] rounded-lg bg-green-900 px-4 py-2 text-sm font-semibold text-white"
            >
              Cancel (recommended)
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void submitUpload(true)}
              className="min-h-[44px] rounded-lg border border-amber-400 bg-white px-4 py-2 text-sm font-medium text-amber-950"
            >
              Keep anyway
            </button>
          </div>
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-xl border border-gray-200 bg-white p-5 shadow-sm"
      >
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          >
            <span aria-hidden="true">⚠️</span>
            <span>{error}</span>
          </div>
        )}

        <div>
          <label
            htmlFor="bill-files"
            className="mb-2 block text-sm font-medium text-gray-800"
          >
            Take a photo or choose files
          </label>
          <input
            id="bill-files"
            type="file"
            multiple
            accept="image/jpeg,image/png,application/pdf"
            onChange={handleFileChange}
            className="block w-full rounded-lg border border-gray-300 p-3 text-sm text-gray-800 file:mr-3 file:min-h-[38px] file:rounded-md file:border-0 file:bg-green-900 file:px-3 file:py-1.5 file:text-sm file:font-semibold file:text-white"
          />
        </div>

        {files.length > 0 && (
          <div className="rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
            <p className="font-medium">
              Selected: {files.length} file{files.length > 1 ? "s" : ""} ({totalMb} MB)
            </p>
            <ul className="mt-1 list-inside list-disc text-xs text-gray-600">
              {files.map((f) => (
                <li key={`${f.name}-${f.size}`}>{f.name}</li>
              ))}
            </ul>
          </div>
        )}

        <button
          type="submit"
          disabled={submitting || files.length === 0}
          className="min-h-[44px] w-full rounded-lg bg-green-900 px-4 py-2.5 text-base font-semibold text-white hover:bg-green-800 disabled:opacity-50"
        >
          {submitting ? "Uploading..." : "Upload bill"}
        </button>
      </form>
    </div>
  );
}
