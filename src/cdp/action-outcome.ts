/** The application may already have acted. A transport failure cannot authorize a second dispatch. */
export class UnconfirmedActionError extends Error {}
