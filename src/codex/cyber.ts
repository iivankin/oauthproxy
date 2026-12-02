import { z } from "zod";

const programs = ["standard", "daybreak_blue", "daybreak_red"] as const;
const programSchema = z.enum(programs);
export const cyberSelectionSchema = z.object({
  access_programs: z.object({ cyber: programSchema.optional() }).optional(),
});
export type CyberProgram = Exclude<typeof programs[number], "standard">;
export type CyberAccess = "blue" | "red" | "none" | "setup_required" | "sign_in_required" | "unavailable";

const verifiedAccessSchema = z.object({ programs: z.array(z.object({
  program: z.string(),
  state: z.string(),
  grants: z.array(z.object({ level: z.string() })),
  individual_blue_security_setup_required: z.boolean().optional(),
  individual_blue_security_signin_required: z.boolean().optional(),
})) });

export function verifiedCyberAccess(value: unknown): CyberAccess {
  const parsed = verifiedAccessSchema.safeParse(value);
  if (!parsed.success) return "unavailable";
  const cyber = parsed.data.programs.find(entry => entry.program === "cyber");
  if (!cyber) return "none";
  if (cyber.state === "active") {
    const levels = cyber.grants.map(grant => grant.level);
    if (levels.some(level => level === "tac3" || level === "government")) return "red";
    if (levels.some(level => level === "tac1" || level === "tac2")) return "blue";
    return "unavailable";
  }
  if (cyber.state !== "inactive") return "unavailable";
  if (cyber.individual_blue_security_setup_required) return "setup_required";
  if (cyber.individual_blue_security_signin_required) return "sign_in_required";
  return "none";
}

export function hasCyberGrant(access: CyberAccess, program: CyberProgram) {
  return access === "red" || (access === "blue" && program === "daybreak_blue");
}

export function daybreakProgram(selection: typeof programs[number] | undefined): CyberProgram | undefined {
  return selection === "standard" ? undefined : selection;
}

export function requiresDaybreak(headers: Headers, model: unknown) {
  return headers.has("x-oaproxy-require-daybreak") || (typeof model === "string" && model.startsWith("gpt-daybreak-"));
}

export const MISSING_DAYBREAK = "This request requires an explicit Daybreak program in access_programs.cyber";

const modelAccessSchema = z.object({ cyber: z.array(z.string()) }).passthrough();
export function modelAccess(value: unknown) {
  return modelAccessSchema.safeParse(value).data;
}

export function catalogPrograms(values: string[], access: CyberAccess) {
  return values.filter(value => {
    if (value === "standard") return true;
    const parsed = programSchema.safeParse(value);
    const program = daybreakProgram(parsed.data);
    return program !== undefined && hasCyberGrant(access, program);
  });
}

export function hasAccountContext(input: unknown, previousResponseId: unknown) {
  return Boolean(previousResponseId) || (Array.isArray(input) && input.some(item =>
    item && typeof item === "object" && (item.encrypted_content != null || item.type === "item_reference")));
}
