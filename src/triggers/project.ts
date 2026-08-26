/**
 * Project trigger — the whole repository, on a schedule, reporting only.
 *
 * This is the one stage that never blocks anything, and that is a design
 * decision rather than an omission. A scheduled sweep over an entire repository
 * finds things nobody introduced today; failing a build at 3am over a
 * pre-existing medium-severity finding trains everyone to ignore the job. It
 * reports, uploads, and stays out of the way — `blockingSeverity: 'none'` in the
 * stage defaults is what actually enforces that.
 *
 * The exception is honest failure: if the reviewer itself could not run, the job
 * says so out loud rather than presenting an empty report as a clean sweep.
 */

export const PROJECT_WORKFLOW_PATH = '.github/workflows/gauntlet-project.yml';

export interface ProjectWorkflowOptions {
  /** Five-field cron, UTC. Default: Mondays at 07:00 UTC. */
  cron?: string;
  backend?: string;
}

export function projectWorkflow(options: ProjectWorkflowOptions = {}): string {
  const cron = options.cron ?? '0 7 * * 1';
  const backend = options.backend ?? 'cli';
  return `name: gauntlet (project)

on:
  schedule:
    - cron: '${cron}'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install gauntlet
        run: npm install -g gauntlet-review

      # The project stage is report-only: it never fails the job on findings.
      # Blanket-swallowing the exit code would also hide exit 3 (bad
      # configuration) and exit 2 (the reviewer failed), which are the two
      # things a scheduled sweep most needs to shout about. So the status is
      # inspected explicitly instead.
      - name: Review whole repository
        run: |
          set +e
          gauntlet review --stage=project --backend=${backend} --format=github
          STATUS=$?
          set -e
          if [ $STATUS -eq 3 ]; then
            echo "::error::gauntlet configuration is invalid; nothing was reviewed"
            exit 1
          fi
          if [ $STATUS -eq 2 ]; then
            echo "::error::gauntlet review was inconclusive; this is not a clean sweep"
            exit 1
          fi
          exit 0

      - name: Upload report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: gauntlet-project-report
          path: .gauntlet/last-report.json
          if-no-files-found: ignore
          retention-days: 90
`;
}

/** What `gauntlet init` prints for people who do not run GitHub Actions. */
export const PROJECT_MANUAL_INSTRUCTIONS = `Project review runs the whole repository and never blocks. Run it on demand:

    gauntlet review --stage=project

Or on a schedule of your own — cron, a CI job, a launchd timer:

    0 7 * * 1  cd /path/to/repo && gauntlet review --stage=project --format=json > report.json

Exit codes: 0 = reviewed, 2 = the reviewer failed (not a clean sweep), 3 = bad configuration.`;
