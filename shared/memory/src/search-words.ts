// A complete list needs entries that hold every word that matters. Question words and articles would
// either match everything or, required as well, nothing.
// Only words that carry nothing in any of these languages: "war", "die", "son" or "comment" mean something in one of them.
const FILLERS = new Set((
  "a an the and or of in on at to from for with without by about into is are was were be been do does did has have had i you he she it we they me my your his her our their this that these those what when where who why which how many much every any there "
  + "der das den dem des ein eine einen einem einer und oder von vom im am auf zu zum zur mit ohne für über bei ist sind waren wird wurde haben ich du er wir ihr mein dein sein unser wann wo wer warum welche welcher welches wie viele viel jede jeder jedes "
  + "le la les une et ou du dans avec est sont que qui quoi quand où combien los las una y del qué cuándo dónde cómo cuántos"
).split(" "));

/** Words a ranked search leaves out, in the languages people search in here. */
export const SEARCH_STOP_WORD = /^(and|or|not|und|oder|der|die|das|ein|eine|mit|von|für|fuer|auf|aus|bei|dem|den|des|ist|sind|war|hat|wie|was|wer|the|for|with|from|that|this|are|was)$/i;

/** The words of a query a listed entry must hold: punctuation gone, fillers dropped unless nothing else is left. */
export function listingWords(query: string): string[] {
  const words = query.normalize("NFC").replace(/[\x00-\x1f"]/g, " ").split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}%€$+#]+$/gu, "")).filter(Boolean);
  // "What's", "I've", "it'll": the part before the apostrophe decides.
  const telling = words.filter((word) => !FILLERS.has(word.toLowerCase().replace(/['’](s|re|ve|ll|d|m)$/, "")));
  return [...new Set(telling.length ? telling : words)].slice(0, 12);
}

/** What a list was really made with, whenever that is not simply the query itself. */
export const listingNote = (query: string, words: string[], where: string): string =>
  !words.length || (words.length === 1 && words[0] === query.trim()) ? ""
    : ` ${where} ${words.length > 1 ? "all of" : "the word"}: ${words.join(", ")}`;

/** Scripts written without spaces: a word index cannot find a word inside a sentence there. */
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Names of stored chronicle files. Uploads accept plain names only; files from before that rule can carry spaces,
 * brackets, accents (also decomposed ones) and quotes. Never a leading dot, "..", a path separator or a control character. */
export const STORED_NAME_SOURCE = "(?!\\.)(?!.*\\.\\.)[\\p{L}\\p{M}\\p{N}_. ()\\[\\]&,+'’!?=@~–—-]{1,200}\\.md";
export const STORED_NAME = new RegExp(`^${STORED_NAME_SOURCE}$`, "u");
/** Uploads once accepted leading and doubled dots; such files must stay readable and, above all, deletable. */
export const isStoredName = (name: string): boolean => STORED_NAME.test(name) || /^[A-Za-z0-9._-]{1,200}\.md$/.test(name);
