/** The row of sign_in_state with the owner's list. On its own because src/lib/identity.ts builds SQL from it when it loads. */
export const NETWORKS = "NETWORKS";
/** A column for the identity reads. */
export const NETWORKS_SELECT = `(SELECT n.value FROM sign_in_state n WHERE n.name = '${NETWORKS}') AS networks`;
