import { z } from 'zod';

export const colorSchema = z.string().regex(/^#[0-9a-f]{6}$/iu).transform((color) => color.toLowerCase());
export const appearanceSchema = z.strictObject({
  background: colorSchema,
  accent: colorSchema,
  fontFamily: z.enum(['system', 'sans', 'serif', 'mono']),
  fontSize: z.number().int().min(14).max(20),
});
export type Appearance = z.infer<typeof appearanceSchema>;

export const defaultAppearance: Appearance = {
  background: '#f6f5f1',
  accent: '#526647',
  fontFamily: 'system',
  fontSize: 15,
};
