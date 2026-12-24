# Select whole test files, not single tests

We track which functions each test file executes, but always run or remove the whole file. In a simulated edit of every executed named function, narrowing from files to single tests cut worker time only from 8.1% to 6.3% on hono and from 23.1% to 21.6% on ufo, because the file must still be imported. Revisit if a repo with slow tests shows a larger gain.
