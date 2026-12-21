// Match the phone gallery (mobile-library/pc/video-library.mjs) without importing Node dependencies.
export function screenshotSize(bytes: number): string {
  const unit = bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${["B", "KB", "MB"][unit]}`;
}
