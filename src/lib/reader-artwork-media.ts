export const READER_ARTWORK_MEDIA_WIDTHS = [480, 960] as const;
export type ReaderArtworkMediaWidth = typeof READER_ARTWORK_MEDIA_WIDTHS[number];

export function readerArtworkMediaUrl(id: string, width?: ReaderArtworkMediaWidth) {
  const path = `/api/reader-artworks/${encodeURIComponent(id)}`;
  return width ? `${path}?width=${width}` : path;
}

export function readerArtworkMediaSrcSet(id: string) {
  return READER_ARTWORK_MEDIA_WIDTHS.map((width) => `${readerArtworkMediaUrl(id, width)} ${width}w`).join(", ");
}
