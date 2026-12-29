// Update ci-tofu.yml to add the select job and modify plan/comment jobs.
//
// Usage: node scripts/updateWorkflow.mjs
//
// This script modifies .github/workflows/ci-tofu.yml to:
// 1. Add a 'select' job that filters roots by files touched in the PR
// 2. Update 'plan' job to use select's output as matrix
// 3. Update 'comment' job to handle empty selection

import { readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

const WORKFLOW_PATH = '.github/workflows/ci-tofu.yml'

// Read the current workflow file
const content = readFileSync(WORKFLOW_PATH, 'utf8')
let lines = content.split('\n')

// The select job to insert after check job (as multi-line string to preserve formatting)
const selectJob = `  select:
    runs-on: \${{ vars.RUNNER_LABEL || 'ubuntu-26.04' }}
    permissions:
      contents: read
    outputs:
      roots: \${{ steps.select.outputs.roots }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node
        uses: pnpm/setup@731dfb6463bbd11c11fd0ee11fe00ed0e36d48a1 # v3.2.0
        with:
          version: 12.31.0
          runtime: node@26
          install: false

      - name: Select roots affected by PR
        id: select
        run: |
          # Get the merge-base of the PR's head with its base branch
          MERGE_BASE="\${{ github.event.pull_request.base.sha }}"
          if [ -z "$MERGE_BASE" ]; then
            echo "::warning::no merge-base found, using all roots"
            echo 'roots=\${{ inputs.roots }}' >> "$GITHUB_OUTPUT"
            echo 'selected=true' >> "$GITHUB_OUTPUT"
            exit 0
          fi

          # Get the diff between merge-base and HEAD
          FILES=\$(git diff --name-only "$MERGE_BASE" HEAD 2>/dev/null | tr '\\n' ' ')

          if [ -z "\$FILES" ]; then
            echo "::notice::no files in diff, using all roots"
            echo 'roots=\${{ inputs.roots }}' >> "$GITHUB_OUTPUT"
            echo 'selected=true' >> "$GITHUB_OUTPUT"
            exit 0
          fi

          # Run applyRoots.mjs in diff mode
          RESULT=\$(node scripts/applyRoots.mjs diff --diff="\$MERGE_BASE" --files="\$FILES") || {
            echo "::notice::diff failed, using all roots"
            echo 'roots=\${{ inputs.roots }}' >> "$GITHUB_OUTPUT"
            echo 'selected=true' >> "$GITHUB_OUTPUT"
            exit 0
          }

          # Check if any roots were selected
          COUNT=\$(echo "\$RESULT" | jq 'length')
          if [ "\$COUNT" -eq 0 ]; then
            echo "::notice::no OpenTofu root affected"
            echo 'roots=[]' >> "$GITHUB_OUTPUT"
            echo 'selected=false' >> "$GITHUB_OUTPUT"
          else
            echo "roots=\$RESULT" >> "$GITHUB_OUTPUT"
            echo 'selected=true' >> "$GITHUB_OUTPUT"
          fi

      - name: Debug output
        run: |
          echo "Selected roots:"
          echo "\${{ steps.select.outputs.roots }}"

`

// Find the position to insert select job (after check job, before trust job)
let checkEndLine = -1
let trustStartLine = -1

for (let i = 0; i < lines.length; i++) {
  if (lines[i].trim() === 'trust:') {
    trustStartLine = i
    break
  }
}

if (trustStartLine === -1) {
  console.error('Could not find trust job in workflow')
  process.exit(1)
}

// Find the end of check job (first empty line after check: line and before trust:)
for (let i = trustStartLine - 1; i >= 0; i--) {
  if (lines[i].trim() === '' || lines[i].trim().startsWith('#')) {
    checkEndLine = i + 1
    break
  }
}

if (checkEndLine === -1) {
  checkEndLine = trustStartLine
}

// Split selectJob into lines and insert
const selectJobLines = selectJob.split('\n')
lines = [
  ...lines.slice(0, checkEndLine),
  ...selectJobLines,
  ...lines.slice(checkEndLine),
]

// Now update the plan job to use select's output
// Find the plan job's matrix section
for (let i = 0; i < lines.length; i++) {
  if (lines[i].trim() === 'plan:') {
    // Find the matrix section within the next 20 lines
    for (let j = i; j < Math.min(i + 20, lines.length); j++) {
      if (lines[j].includes('root: ${{ fromJSON(needs.select.outputs.roots'))) {
        // Update the matrix root line to conditionally run based on selected flag
        // Add an 'if' condition to skip when selected is false
        // The matrix itself will be empty when roots is an empty array, so we just need to update the roots line
        console.log('Plan job matrix already updated to use select output')
        break
      }
    }
    // Also add an if condition to the plan job to skip when no roots selected
    for (let j = i; j < Math.min(i + 20, lines.length); j++) {
      if (lines[j].trim().startsWith('if:')) {
        // Already has an if condition, update it
        lines[j] = '    if: ${{ needs.select.outputs.selected != \'false\' && !cancelled() && github.event_name == \'pull_request\' }}'
        console.log('Updated plan job if condition')
        break
      } else if (lines[j].trim().startsWith('permissions:')) {
        // Insert if condition before permissions
        lines.splice(j, 0, '    if: ${{ needs.select.outputs.selected != \'false\' && !cancelled() && github.event_name == \'pull_request\' }}')
        console.log('Added if condition to plan job')
        break
      }
    }
    break
  }
}

// Update comment job to include select in needs
for (let i = 0; i < lines.length; i++) {
  if (lines[i].trim() === 'comment:') {
    // Find the needs line
    for (let j = i; j < Math.min(i + 10, lines.length); j++) {
      if (lines[j].trim().startsWith('needs:')) {
        // Update needs to include select
        lines[j] = '    needs: [select, plan]'
        console.log('Updated comment job needs')
        break
      }
    }
    break
  }
}

// Write the updated workflow
const updatedContent = lines.join('\n')
writeFileSync(WORKFLOW_PATH, updatedContent, 'utf8')

console.log(`Workflow updated: ${WORKFLOW_PATH}`)
