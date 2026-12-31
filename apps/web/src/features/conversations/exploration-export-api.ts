import { fetchApiDownload, jsonRequestInit, type ApiDownloadResult } from '@/lib/http';

export async function exportExplorationCsv(resultId: string): Promise<ApiDownloadResult> {
  return fetchApiDownload(
    '/api/v1/exploration/exports',
    jsonRequestInit('POST', { format: 'csv', resultId }),
    { skipForbiddenHandler: true },
  );
}

export async function exportExplorationMarkdown(
  target: { readonly presentationId: string } | { readonly taskId: string },
): Promise<ApiDownloadResult> {
  return fetchApiDownload(
    '/api/v1/exploration/exports',
    jsonRequestInit('POST', { format: 'markdown', ...target }),
    { skipForbiddenHandler: true },
  );
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
