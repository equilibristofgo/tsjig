#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
PORT="${ANTORA_PORT:-8091}"
BUILD_ONLY=false
TARGETS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port|-p) PORT="$2"; shift 2 ;;
    --build-only) BUILD_ONLY=true; shift ;;
    *) TARGETS+=("$1"); shift ;;
  esac
done

cd "$ROOT_DIR"

START_PATHS=()
if [[ ${#TARGETS[@]} -gt 0 ]]; then
  for t in "${TARGETS[@]}"; do
    rel="${t#./}"
    if [[ -f "$rel/antora.yml" ]]; then START_PATHS+=("$rel")
    elif [[ -f "$rel/docs/antora.yml" ]]; then START_PATHS+=("$rel/docs")
    else echo "❌ No antora.yml found under '$t'" >&2; exit 1; fi
  done
else
  while IFS= read -r f; do
    dir="$(dirname "$f")"
    START_PATHS+=("${dir#./}")
  done < <(find . -maxdepth 4 -name "antora.yml" -not -path "./build/*" -not -path "./node_modules/*" -not -path "./.git/*" | sort)
fi

if [[ ${#START_PATHS[@]} -eq 0 ]]; then
  echo "❌ No antora.yml files found." >&2; exit 1
fi

COMP_NAMES=()
COMP_TITLES=()
COMP_VERSIONS=()
for sp in "${START_PATHS[@]}"; do
  cname="$(awk -F': ' '/^name:/ {print $2; exit}' "${sp}/antora.yml" | tr -d "'\" ")"
  ctitle="$(awk -F': ' '/^title:/ {print $2; exit}' "${sp}/antora.yml" | tr -d "'\"")"
  cver="$(awk -F': ' '/^version:/ {print $2; exit}' "${sp}/antora.yml" | tr -d "'\" ")"
  COMP_NAMES+=("${cname}")
  COMP_TITLES+=("${ctitle:-$cname}")
  COMP_VERSIONS+=("${cver:-dev}")
done

FIRST_NAME="${COMP_NAMES[0]}"
PLAYBOOK="build/antora-playbook.yml"
SITE_DIR="build/site"
SUPP_UI_DIR="build/supplemental-ui"
mkdir -p "${SUPP_UI_DIR}/partials"

{
  cat <<'EOF'
<header class="header">
  <nav class="navbar">
    <div class="navbar-brand">
      <a class="navbar-item" href="{{{or site.url siteRootPath}}}">{{site.title}}</a>
      {{#if env.SITE_SEARCH_PROVIDER}}
      <div class="navbar-item search hide-for-print">
        <div id="search-field" class="field">
          <input id="search-input" type="text" placeholder="Search tsjig living docs...">
        </div>
      </div>
      {{/if}}
    </div>
    <div id="topbar-nav" class="navbar-menu">
      <div class="navbar-end">
EOF
  if [[ ${#COMP_NAMES[@]} -gt 1 ]]; then
    echo '        <div class="navbar-item has-dropdown is-hoverable">'
    echo '          <a class="navbar-link" href="#">Frontend Sandboxes</a>'
    echo '          <div class="navbar-dropdown">'
    for i in "${!COMP_NAMES[@]}"; do
      echo "            <a class=\"navbar-item\" href=\"{{{siteRootPath}}}/${COMP_NAMES[$i]}/${COMP_VERSIONS[$i]}/index.html\">${COMP_TITLES[$i]}</a>"
    done
    echo '          </div>'
    echo '        </div>'
  fi
  cat <<'EOF'
      </div>
    </div>
  </nav>
</header>
EOF
} > "${SUPP_UI_DIR}/partials/header-content.hbs"

{
  echo "site:"
  echo "  title: tsjig Living Documentation"
  echo "  start_page: ${FIRST_NAME}:ROOT:index.adoc"
  echo "content:"
  echo "  sources:"
  echo "    - url: ${ROOT_DIR}"
  echo "      branches: HEAD"
  echo "      start_paths:"
  for sp in "${START_PATHS[@]}"; do echo "        - ${sp}"; done
  echo "antora:"
  echo "  extensions:"
  echo "    - require: '@antora/lunr-extension'"
  echo "ui:"
  echo "  bundle:"
  echo "    url: https://gitlab.com/antora/antora-ui-default/-/jobs/artifacts/HEAD/raw/build/ui-bundle.zip?job=bundle-stable"
  echo "    snapshot: true"
  echo "  supplemental_files: ${ROOT_DIR}/${SUPP_UI_DIR}"
  echo "output:"
  echo "  dir: ${ROOT_DIR}/${SITE_DIR}"
} > "$PLAYBOOK"

echo "📘 Building tsjig Antora portal from ${#START_PATHS[@]} component(s): ${START_PATHS[*]}"
npx --yes --package @antora/cli --package @antora/site-generator --package @antora/lunr-extension antora "$PLAYBOOK"
echo "✅ Antora site built at: ${ROOT_DIR}/${SITE_DIR}"
[[ "$BUILD_ONLY" == "true" ]] && exit 0
echo "🌐 Serving tsjig Antora portal at http://localhost:${PORT}"
exec python3 -m http.server "$PORT" --directory "$SITE_DIR"
