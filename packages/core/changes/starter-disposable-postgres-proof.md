### Run the storefront proof with a supplied PostgreSQL database

- The starter can mark an empty disposable database and run the storefront
  proof against it without starting Docker. The proof checks the marker
  before issuing any other SQL and refuses a marked database with user
  relations. The proof passes a private runtime URL file to the host with
  `--database-url-file`, gives the browser proof a private owner URL file
  and can pass a prebuilt client with `--static-root`.

Migration: Upgrade replaces the pristine lifecycle, host, host argument parser,
installer, proof kit, runner, tests and proof notes. Preserve customized managed files before
restoring the predecessor bytes and retrying an upgrade that reports a
conflict. Reconcile local changes with the new proof options after applying.
Marking a database is needed only for a newly supplied disposable proof target.
