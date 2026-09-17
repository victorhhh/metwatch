// Stands in for `react-devtools-core` when compiling a standalone binary.
// Ink imports it eagerly but only calls it when its own dev mode is on, which
// a released binary never uses; the real package would add ~10 MB.
export default {
  connectToDevTools(): void { /* never used outside Ink's dev mode */ },
};
