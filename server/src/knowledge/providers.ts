/**
 * The knowledge store uses deterministic lexical embeddings.
 */
export interface EmbeddingProvider { id: string; dim: number; semantic: boolean; note: string; embed(texts: string[]): Float32Array[] }

const STOP = new Set('the a an and or of to in on for is are was were be been by with as at from that this it its into than then so such which who whom whose not no can may might will would should could also these those there their they them we our you your he she his her i if but about over under more most less least very'.split(' '));
const stem = (w: string) => w.replace(/(ization|isation|ations|ation|ings|ing|ness|ments|ment|ities|ity|ies|ied|ed|es|s)$/, '').slice(0, 24);
export function terms(text: string): string[] {
  return (text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z][a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
}
function fnv1a(s: string) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }

/**
 * local-hash-v1: signed feature hashing of stemmed unigrams + bigrams with log term frequency, L2-normalised.
 * It captures LEXICAL overlap (shared terms and phrases), not meaning. Labelled semantic=false everywhere it surfaces.
 */
export const localHashEmbedder: EmbeddingProvider = {
  id: 'local-hash-v1', dim: 512, semantic: false,
  note: 'Deterministic lexical vectors (hashed unigrams + bigrams). No external service. Not a neural semantic model.',
  embed(texts) {
    return texts.map((t) => {
      const v = new Float32Array(512); const ts = terms(t); const tf = new Map<string, number>();
      ts.forEach((w, i) => { tf.set(w, (tf.get(w) ?? 0) + 1); if (i) { const bg = `${ts[i - 1]}_${w}`; tf.set(bg, (tf.get(bg) ?? 0) + 1); } });
      for (const [k, n] of tf) { const h = fnv1a(k); v[h % 512] += (h & 0x80000000 ? -1 : 1) * (1 + Math.log(n)) * (k.includes('_') ? 0.7 : 1); }
      let norm = 0; for (const x of v) norm += x * x; norm = Math.sqrt(norm) || 1; for (let i = 0; i < 512; i++) v[i] /= norm;
      return v;
    });
  },
};
/** Active embedding provider. Additional (neural) providers plug in here; none is configured in this build. */
export function embedder(): EmbeddingProvider {
  const want = process.env.MIA_KB_EMBEDDINGS ?? 'local-hash-v1';
  if (want !== localHashEmbedder.id) throw new Error(`embedding provider "${want}" is not available in this build (configure MIA_KB_EMBEDDINGS=local-hash-v1)`);
  return localHashEmbedder;
}
export const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
export const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
export function cosine(a: Float32Array, b: Float32Array) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
