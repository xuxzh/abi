const featureStoreResetters = new Set<() => void>();

export function registerFeatureStoreResetter(resetter: () => void): () => void {
  featureStoreResetters.add(resetter);
  return () => {
    featureStoreResetters.delete(resetter);
  };
}

export function resetFeatureStores(): void {
  for (const resetter of featureStoreResetters) {
    resetter();
  }
}
