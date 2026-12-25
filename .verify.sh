set -euo pipefail
cd "$(dirname "$0")"
npm run typecheck
bun test
npm run build
