/**
 * Author-name parsing shared by the pipeline and the site (#638).
 *
 * Bibliographic sources mix two name orders: "Tri Dao" and the inverted
 * "Dao, Tri" (OpenAlex returns the latter for some authorships). Code
 * that took "the last whitespace token" as the surname read `tri` from
 * "Dao, Tri" and `L.` from "Hamilton, William L.", which broke version
 * dedup (#637), bib/venue/author matching, the short author credit and
 * BibTeX keys. Every surname reader goes through this module instead.
 *
 * Rules (BibTeX-like, conservative):
 * - "Family, Given" (one comma) and "Family, Suffix, Given" (two commas):
 *   the part before the first comma is the family name. When the part
 *   after a single comma is only a generational suffix ("John Smith,
 *   Jr."), the name is "Given Family" with a suffix instead.
 * - "Given Family": the last word is the family name; trailing suffixes
 *   ("Jr.", "III") are skipped, and lowercase nobiliary particles right
 *   before it ("van der", "de", "von") belong to the family name.
 * - Browser-safe: no Node imports.
 */

export interface AuthorNameParts {
  /** Given names as written ("William L.", "Tri"); may be empty. */
  given: string;
  /** Family name with its particles ("van der Maaten", "Dao"). */
  family: string;
  /** Generational suffix ("Jr.", "III"), or "". */
  suffix: string;
}

/** Generational suffixes. Roman numerals only in capitals, so the
 * Japanese surname "Ii" ("Naoki Ii") is not read as a suffix. */
const SUFFIX_RE = /^(?:[JjSs]r\.?|JR\.?|SR\.?|II|III|IV)$/;

/** Lowercase name particles that belong to the family name. Only these
 * words count (an all-lowercase "yann lecun" stays given + family). */
const PARTICLES: ReadonlySet<string> = new Set([
  "van",
  "von",
  "der",
  "den",
  "de",
  "del",
  "della",
  "des",
  "di",
  "da",
  "das",
  "do",
  "dos",
  "du",
  "la",
  "le",
  "ter",
  "ten",
  "zu",
  "zum",
  "zur",
]);

const isSuffix = (word: string): boolean => SUFFIX_RE.test(word);

/** The name string of one author entry: a plain string or an S2-shape
 * `{name}` object; "" for anything else. */
export function authorNameText(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    const name = (entry as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return "";
}

/** Given / family / suffix of one author entry, or `null` when it has no
 * name. */
export function parseAuthorName(entry: unknown): AuthorNameParts | null {
  const name = authorNameText(entry).replace(/\s+/g, " ").trim();
  if (!name) return null;
  const segments = name.split(",").map((s) => s.trim());
  const rest = segments.slice(1).filter(Boolean);
  if (segments[0] && rest.length > 0) {
    // "John Smith, Jr." -> natural order with a suffix.
    if (rest.length === 1 && isSuffix(rest[0] as string)) {
      const inner = parseNatural(segments[0] as string);
      return inner ? { ...inner, suffix: rest[0] as string } : null;
    }
    // "Smith, Jr., John" or "Dao, Tri".
    const suffix = rest.length >= 2 && isSuffix(rest[0] as string) ? (rest[0] as string) : "";
    const given = (suffix ? rest.slice(1) : rest).join(" ");
    return { given, family: segments[0] as string, suffix };
  }
  return parseNatural(name.replace(/,/g, " ").trim());
}

function parseNatural(name: string): AuthorNameParts | null {
  const words = name.split(" ").filter(Boolean);
  let suffix = "";
  while (words.length > 1 && isSuffix(words[words.length - 1] as string)) {
    suffix = words.pop() as string;
  }
  if (words.length === 0) return null;
  let start = words.length - 1;
  // Particles join the family name, but at least one given word remains.
  while (start > 1 && PARTICLES.has(words[start - 1] as string)) start -= 1;
  return {
    given: words.slice(0, start).join(" "),
    family: words.slice(start).join(" "),
    suffix,
  };
}

/** Display family name ("Dao", "van der Maaten", "Veličković"); "" when
 * the entry has no name. */
export function authorFamilyName(entry: unknown): string {
  return parseAuthorName(entry)?.family ?? "";
}

/** Accent-folded, lowercased words of `text` (letters and digits only). */
export function foldNameWords(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Comparison key of the surname: the last word of the family name,
 * accent-folded and lowercased ("Dao, Tri" and "Tri Dao" -> "dao";
 * "Laurens van der Maaten" and "van der Maaten, L." -> "maaten";
 * "Petar Veličković" -> "velickovic"). "" when there is none. */
export function authorSurnameKey(entry: unknown): string {
  const words = foldNameWords(authorFamilyName(entry));
  return words[words.length - 1] ?? "";
}

/** Accent-folded, lowercased first letter of the given name ("Dao, Tri"
 * -> "t"); "" when the name has no given part. */
export function authorGivenInitial(entry: unknown): string {
  const words = foldNameWords(parseAuthorName(entry)?.given ?? "");
  return (words[0] ?? "").slice(0, 1);
}
