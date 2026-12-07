// The personal connector creates the final windows after the display is ready.
// Restore account storage first; don't load then replace the same websites.
export function restoreLaunchUrls(seed){return seed.nativeIdleExtensionPath?[]:(seed.urls||[])}
