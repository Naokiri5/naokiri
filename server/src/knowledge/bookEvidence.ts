import type Anthropic from '@anthropic-ai/sdk';

/** Keep retrieved book data in provider-native text documents, with bounded metadata and excerpts. */
export function bookEvidenceDocument(title: string, excerpt: string, context: string, location?: string): Anthropic.Beta.BetaRequestDocumentBlock {
  const reference = location ? `Source location: ${location.slice(0, 120)}\n` : '';
  return {
    type: 'document',
    title: title.slice(0, 450),
    context: (reference + context).slice(0, 250),
    source: { type: 'text', media_type: 'text/plain', data: excerpt.slice(0, 900) },
  };
}
