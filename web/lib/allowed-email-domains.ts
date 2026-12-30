// Decides which Google accounts can sign in, from the `ALLOWED_EMAIL_DOMAINS`
// env var: a comma-separated list of Google Workspace domains (whitespace and
// case don't matter). `*` lets any Google account in. When the variable is
// unset or empty, every Google sign-in is refused.
//
// The list is compared with the `hd` claim in the Google profile, never with
// the email address. Someone with a company address can make a personal Google
// account on it and keep it after they leave. Such an account has no `hd`.

const ANY_GOOGLE_ACCOUNT = "*";

// `components/auth/auth-error-banner.tsx` has a message for each code.
interface SignInRefusal {
  error: "account_not_allowed" | "sign_in_not_configured";
}

function getAllowedDomains(): Set<string> {
  const entries = (process.env.ALLOWED_EMAIL_DOMAINS ?? "").split(",");
  return new Set(
    entries.map((entry) => entry.trim().toLowerCase()).filter(Boolean)
  );
}

/**
 * Returns the refusal for a Google profile that can't sign in, or `undefined`
 * when it can. Logs each refusal without the person's email or name.
 */
export function refuseGoogleSignIn(
  profile: Record<string, unknown> | undefined
): SignInRefusal | undefined {
  const allowed = getAllowedDomains();
  const domain =
    typeof profile?.hd === "string" ? profile.hd.toLowerCase() : "";
  const account = domain
    ? `an account from the Google Workspace domain ${domain}`
    : "an account with no Google Workspace domain";

  if (allowed.size === 0) {
    console.warn(
      `[auth] refused ${account}: ALLOWED_EMAIL_DOMAINS is not set, so nobody can sign in with Google`
    );
    return { error: "sign_in_not_configured" };
  }
  if (allowed.has(ANY_GOOGLE_ACCOUNT) || (domain && allowed.has(domain))) {
    return;
  }
  console.warn(
    `[auth] refused ${account}: it is not allowed by ALLOWED_EMAIL_DOMAINS`
  );
  return { error: "account_not_allowed" };
}
