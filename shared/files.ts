import { z } from 'zod';
import { fileLocationSchema, idSchema, relativePathSchema, titleSchema } from './actions.ts';
import type { FileLocation } from './actions.ts';

export const DEMO_ROOT_ID = 'demo';
export const MAX_NOTE_BYTES = 1024 * 1024;
export const MAX_PDF_BYTES = 128 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

export const fileKindSchema = z.enum(['markdown', 'pdf', 'video']);
export type FileKind = z.infer<typeof fileKindSchema>;
export const localPickerSchema = z.strictObject({
  kind: z.enum(['markdown', 'pdf', 'video', 'obsidian-note', 'obsidian-vault', 'vscode-file', 'vscode-folder', 'root-folder']),
  rootId: idSchema.optional(),
});
export type LocalPickerRequest = z.infer<typeof localPickerSchema>;
export type LocalPickerResult =
  | { kind: 'document'; location: FileLocation }
  | { kind: 'obsidian'; vault: string; file: string }
  | { kind: 'path'; path: string };
export const rootSchema = z.strictObject({
  id: idSchema,
  label: titleSchema,
  directory: z.string().min(1).max(1800),
  writable: z.boolean(),
  followLinks: z.boolean().default(false),
});
export type RootGrant = z.infer<typeof rootSchema>;
export type RootGrantInput = z.input<typeof rootSchema>;
export const rootUpdateSchema = z.strictObject({
  id: idSchema,
  writable: z.boolean().optional(),
  followLinks: z.boolean().optional(),
});
export type RootGrantUpdate = z.infer<typeof rootUpdateSchema>;
export const librarySchema = z.strictObject({
  rootId: idSchema,
  folder: z.union([z.literal(''), relativePathSchema]),
  kind: z.enum(['all', 'markdown', 'pdf', 'video']),
  search: z.string().max(120),
});
export type LibraryQuery = z.infer<typeof librarySchema>;
export const noteWriteSchema = z.strictObject({
  ...fileLocationSchema.shape,
  version: z.string().regex(/^[a-f0-9]{64}$/u),
  text: z.string().max(MAX_NOTE_BYTES).refine((text) => text.isWellFormed() && !text.includes('\x00')),
});
export const noteCreateSchema = z.strictObject({
  rootId: idSchema,
  path: relativePathSchema.refine((value) => /\.md$/iu.test(value), '笔记文件名必须以 .md 结尾'),
  text: z.string().max(MAX_NOTE_BYTES).refine((text) => text.isWellFormed() && !text.includes('\x00')).default(''),
});
export type NoteCreateInput = z.infer<typeof noteCreateSchema>;
export const imageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type ImageMimeType = z.infer<typeof imageMimeSchema>;
export const noteAssetUploadSchema = z.strictObject({
  rootId: idSchema,
  notePath: relativePathSchema.refine((value) => /\.md$/iu.test(value), '请提供有效的笔记路径'),
  mimeType: imageMimeSchema,
  dataBase64: z.string().min(4).max(15_000_000),
});
export type NoteAssetUpload = z.infer<typeof noteAssetUploadSchema>;
export const noteAssetReadSchema = z.strictObject({
  rootId: idSchema,
  notePath: relativePathSchema,
  ref: z.string().trim().min(1).max(1200).refine((value) => value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value)),
});
export type ListedFile = { path: string; kind: FileKind };
export type FileListing = { files: ListedFile[]; limited: boolean };
export type NoteDocument = { text: string; version: string; obsidianUri: string; writable: boolean };
export type NoteSaveResult = { note: NoteDocument; backupFile: string };

export function fileKind(path: string): FileKind | undefined {
  if (/\.md$/iu.test(path)) return 'markdown';
  if (/\.pdf$/iu.test(path)) return 'pdf';
  if (/\.(?:mp4|webm|m4v)$/iu.test(path)) return 'video';
}
