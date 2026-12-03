import { Buffer } from 'node:buffer';
import * as vscode from 'vscode';
import type { LanguageModelV4ToolResultOutput } from '@ai-sdk/provider';

export interface HostDataPart {
  mimeType: string;
  data: unknown;
}

type ToolContent = Extract<LanguageModelV4ToolResultOutput, { type: 'content' }>['value'][number];

function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function marshalledData(value: unknown): boolean {
  return value instanceof vscode.LanguageModelDataPart || recordObject(value)?.$mid === 24;
}

export function hostDataPart(value: unknown): HostDataPart | undefined {
  const candidate = recordObject(value);
  if (!candidate || !marshalledData(value)) return undefined;
  if (typeof candidate.mimeType !== 'string' || !('data' in candidate)) {
    throw new Error('Invalid VS Code language model data part.');
  }
  return { mimeType: candidate.mimeType, data: candidate.data };
}

export function hostDataBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (typeof data !== 'string' || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(data) ||
    (data.includes('=') && data.length % 4 !== 0)) throw new Error('Invalid base64 data part.');
  const bytes = Buffer.from(data, 'base64');
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (bytes.toString('base64').replace(/=+$/, '') !== normalized) throw new Error('Invalid base64 data part.');
  return bytes;
}

export function textDataMime(mimeType: string): boolean {
  return mimeType.startsWith('text/') || mimeType === 'application/json' || mimeType.endsWith('+json');
}

function validContentType(mimeType: string): string {
  const normalized = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!normalized || normalized.includes(' ')) throw new Error(`Invalid tool-result data type: ${mimeType}.`);
  return normalized;
}

function dataToolContent(part: HostDataPart): ToolContent | undefined {
  const mimeType = validContentType(part.mimeType);
  if (mimeType === 'cache_control') return undefined;
  const bytes = hostDataBytes(part.data);
  if (textDataMime(mimeType)) return { type: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  // V4 folds the old `image-data`/`file-data` distinction into a single `file`
  // part: the media type says what it is, and the data is a tagged union.
  return { type: 'file', mediaType: mimeType, data: { type: 'data', data: Buffer.from(bytes).toString('base64') } };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function knownTextPart(part: unknown): ToolContent | undefined {
  if (part instanceof vscode.LanguageModelTextPart) return { type: 'text', text: part.value };
  if (typeof part === 'string') return { type: 'text', text: part };
  const value = stringValue(recordObject(part)?.value);
  return value === undefined ? undefined : { type: 'text', text: value };
}

function rejectedContent(part: unknown): ToolContent {
  if (typeof part === 'undefined' || typeof part === 'function' || typeof part === 'symbol') {
    throw new Error('Unsupported tool-result content.');
  }
  return { type: 'text', text: JSON.stringify(part) };
}

function textToolContent(part: unknown): ToolContent {
  return knownTextPart(part) ?? rejectedContent(part);
}

export function toolResultOutput(content: readonly unknown[]): LanguageModelV4ToolResultOutput {
  const parts: ToolContent[] = [];
  for (const part of content) {
    const data = hostDataPart(part);
    const mapped = data ? dataToolContent(data) : textToolContent(part);
    if (mapped) parts.push(mapped);
  }
  if (parts.every((part) => part.type === 'text')) {
    return { type: 'text', value: parts.map((part) => part.text).join('\n') };
  }
  return { type: 'content', value: parts };
}

function isFileToolContent(part: ToolContent): boolean {
  return part.type === 'file' && part.mediaType.startsWith('image/');
}

/**
 * Replace image parts with a note the model can actually read.
 *
 * Only needed where the transport cannot carry tool-result images -- see
 * toolImageSupport(). The chat-completions codec falls back to
 * `JSON.stringify` for a multi-part tool output, which turns an image part into
 * `{"type":"file","data":{"type":"data","data":"<base64>"}}` in the *text*
 * channel: the model receives a wall of base64 instead of pixels, and has no
 * way to know an image was ever intended. Replacing the part with readable text
 * is strictly better than shipping the payload.
 */
export function replaceToolImagesWithNote(
  output: LanguageModelV4ToolResultOutput
): LanguageModelV4ToolResultOutput {
  if (output.type !== 'content') return output;
  const images = output.value.filter(isFileToolContent).length;
  if (!images) return output;
  const noun = images === 1 ? 'an image' : `${images} images`;
  return {
    type: 'content',
    value: [
      ...output.value.filter((part) => !isFileToolContent(part)),
      {
        type: 'text',
        text: `[Attached ${noun} omitted: this provider protocol cannot carry images inside ` +
          'tool results. Use a vision model on the responses or messages protocol to see them.]',
      },
    ],
  };
}
