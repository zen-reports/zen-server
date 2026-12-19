export type Env = {
  Variables: {
    tenantId: string;
    scopedProjectId: string | null;
    /** Set by the global error handler once an unhandled error has been logged, so request logging does not duplicate it. */
    errorLogged?: boolean;
  };
};
