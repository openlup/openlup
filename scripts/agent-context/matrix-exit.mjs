// The lookup matrix exit code: a failed row fails the matrix unless it is exploratory, which reports and never gates.
export const matrixExitCode = (results) => (results.some((result) => !result.exploratory && !result.pass) ? 1 : 0);
