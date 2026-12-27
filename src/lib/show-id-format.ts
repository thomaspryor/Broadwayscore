/** True for the shape every show id has. The admin routes build a file path from it, so no slashes or dots. */
export function isShowId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,199}$/.test(value);
}
