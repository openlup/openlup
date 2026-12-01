/** Git for release and admission checks must not resolve through the candidate's PATH. */
export const SYSTEM_GIT = process.platform === "win32"
  ? "C:\\Program Files\\Git\\cmd\\git.exe"
  : "/usr/bin/git";
