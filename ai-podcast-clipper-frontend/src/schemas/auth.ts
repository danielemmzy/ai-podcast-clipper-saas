import { z } from "zod";

export const signupSchema = z.object({
  email: z.string().email("Please enter a valid email address"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  /**
   * Required only on an installation with `OPERATOR_SIGNUP_CODE` set. Kept
   * optional in the form schema so the same page works when signup is opened
   * explicitly, and validated against the environment in the action.
   */
  inviteCode: z.string().optional(),
});

export const loginSchema = z.object({
  email: z.string().email("Please enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

export type SignupFormValues = z.infer<typeof signupSchema>;
export type LoginFormValues = z.infer<typeof loginSchema>;
