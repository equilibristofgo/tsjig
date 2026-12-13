import { z } from "zod";

/** UserSchema validates user API responses at runtime using Zod. */
export const UserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  priority: z.enum(["low", "medium", "high"]),
});

/** User is the inferred TypeScript contract derived from UserSchema. */
export type User = z.infer<typeof UserSchema>;

/** listUsers fetches and validates all users from the OpenAPI /api/v1/users endpoint. */
export async function listUsers(): Promise<User[]> {
  const res = await fetch("/api/v1/users");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return z.array(UserSchema).parse(await res.json());
}
