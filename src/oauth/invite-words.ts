/** The words of the pages behind an invite link, up to the button that links a sign-in. Like those for a code (src/email-codes/words.ts), both languages are here. */
import { wantsItalian } from "../email-codes/words";

const en = {
  lang: "en",
  choose: "Choose how you sign in", chooseAbout: "From now on it opens the account below. Stop here if that is not your account.",
  passkey: "Create your passkey", passkeyAbout: "From now on it opens the account below, with your fingerprint, face or screen lock. Stop here if that is not your account.",
  instead: "Or, instead of a passkey:", sso: "Sign in with single sign-on", google: "Sign in with Google",
  link: "Link your sign-in", linkAbout: "From now on this sign-in will open the account below. Stop here if that is not your account.", linkButton: "Link",
  name: "Name", email: "Email", notGiven: "not given", account: "Account here", kind: "Kind of account", child: "Child account",
};
export type InviteWords = typeof en;
const it: InviteWords = {
  lang: "it",
  choose: "Scegli come accedere", chooseAbout: "D’ora in poi aprirà l’account qui sotto. Fermati se non è il tuo.",
  passkey: "Crea la tua passkey", passkeyAbout: "D’ora in poi aprirà l’account qui sotto, con l’impronta, il volto o il blocco schermo. Fermati se non è il tuo.",
  instead: "Oppure, al posto di una passkey:", sso: "Accedi con il single sign-on", google: "Accedi con Google",
  link: "Collega il tuo accesso", linkAbout: "D’ora in poi questo accesso aprirà l’account qui sotto. Fermati se non è il tuo.", linkButton: "Collega",
  name: "Nome", email: "Email", notGiven: "non indicato", account: "Account qui", kind: "Tipo di account", child: "Account figlio",
};

export const inviteWords = (request: Request): InviteWords => (wantsItalian(request) ? it : en);
