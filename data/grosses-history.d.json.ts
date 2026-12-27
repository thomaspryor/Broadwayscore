// Hand-written type for data/grosses-history.json, which TypeScript prefers over the JSON
// (allowArbitraryExtensions). Inferring a type from every row of the real file
// ran tsc out of memory (BRO-10018). Rows are `unknown`: cast at the import.
declare const data: { _meta: Record<string, unknown>; weeks: Record<string, unknown> };
export default data;
