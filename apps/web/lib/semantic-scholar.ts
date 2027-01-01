/** Every link to Semantic Scholar is built here: the API licence asks
 * public uses to point at https://www.semanticscholar.org/ with
 * utm_source=api (#1174). `path` may already carry a query. */
export function semanticScholarPageUrl(path = ""): string {
  const sep = path.includes("?") ? "&" : "?";
  return `https://www.semanticscholar.org/${path}${sep}utm_source=api`;
}
