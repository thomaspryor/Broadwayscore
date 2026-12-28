// Hand-written type for data/cast-manifest.json, which TypeScript prefers over the JSON
// (allowArbitraryExtensions). Inferring a type from every row of the real file
// ran tsc out of memory (BRO-10018). Rows are `unknown`: cast at the import.
declare const data: { entries: unknown[] };
export default data;
