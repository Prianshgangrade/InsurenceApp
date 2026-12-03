// Claim-document files: the limits of context/02 section 8.1 / 04 section 6.9.3 (the server re-checks everything), a
// bytes reader that also works where File.arrayBuffer() is missing, and size formatting.
export const CLAIM_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export const CLAIM_FILE_ACCEPT = CLAIM_FILE_TYPES.join(",");
export const MAX_CLAIM_FILE_BYTES = 5 * 1024 * 1024;

/** A friendly message when the file can never be accepted, else null. */
export function validateClaimFile(file: Pick<File, "type" | "size">): string | null {
  if (file.size === 0) return "This file is empty. Choose a different file.";
  if (!(CLAIM_FILE_TYPES as readonly string[]).includes(file.type)) return "Upload a PDF, JPG or PNG file.";
  if (file.size > MAX_CLAIM_FILE_BYTES) return "This file is larger than 5 MB. Choose a smaller file.";
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The file's bytes. Uses Blob.arrayBuffer() when the platform has it, else FileReader. */
export function readFileBytes(file: Blob): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
    reader.readAsArrayBuffer(file);
  });
}
