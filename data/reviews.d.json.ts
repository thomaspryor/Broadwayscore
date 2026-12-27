// Hand-written type for data/reviews.json, which TypeScript prefers over the JSON
// (allowArbitraryExtensions). Inferring a type from every row of the real file
// ran tsc out of memory (BRO-10018). Rows are `unknown`: cast at the import.
declare const data: { _meta: { lastUpdated: string }; reviews: unknown[] };
export default data;
