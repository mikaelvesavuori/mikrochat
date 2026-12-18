#!/bin/bash

set -e

MIKROCHAT_CLI_VERSION="1"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

BIN_DIR="$HOME/.local/bin"

print_error() {
    echo -e "${RED}Error: $1${NC}" >&2
}

print_success() {
    echo -e "${GREEN}$1${NC}"
}

print_info() {
    echo -e "${YELLOW}$1${NC}"
}

create_cli() {
    mkdir -p "$BIN_DIR"

    cat > "$BIN_DIR/mikrochat" << 'EOF'
#!/bin/bash

set -e

INSTALL_DIR="$HOME/.mikrochat"
VERSION_FILE="$INSTALL_DIR/VERSION"
API_FILE="$INSTALL_DIR/api/lib/mikrochat.mjs"
APP_DIR="$INSTALL_DIR/app"
DOWNLOAD_BASE="https://releases.mikrosuite.com"
GITHUB_LATEST_URL="https://api.github.com/repos/mikaelvesavuori/mikrochat/releases/latest"

print_error() {
    echo -e "\033[0;31mError: $1\033[0m" >&2
}

print_success() {
    echo -e "\033[0;32m$1\033[0m"
}

print_info() {
    echo -e "\033[1;33m$1\033[0m"
}

# Download a file from $DOWNLOAD_BASE to the target path
download_file() {
    local url="$1"
    local output="$2"

    if command -v curl &> /dev/null; then
        curl -sSfL -o "$output" "$url"
    elif command -v wget &> /dev/null; then
        wget -q -O "$output" "$url"
    else
        print_error "Neither curl nor wget is available"
        exit 1
    fi
}

# Fail-closed SHA-256 verification of the downloaded release archives
verify_checksums() {
    local work_dir="$1"
    local sums_file="$work_dir/mikrochat_SHA256SUMS.txt"
    local checked_file="$work_dir/checked-sums.txt"

    if [ ! -f "$sums_file" ]; then
        print_error "Checksum file mikrochat_SHA256SUMS.txt is missing - refusing to install"
        exit 1
    fi

    grep -E 'mikrochat_(app|api)_latest\.zip' "$sums_file" > "$checked_file" || {
        print_error "Could not find the release archives in the checksum file - refusing to install"
        exit 1
    }

    if command -v sha256sum &> /dev/null; then
        (cd "$work_dir" && sha256sum -c "$checked_file") || {
            print_error "Checksum verification failed - the download may be corrupted or tampered with"
            exit 1
        }
    elif command -v shasum &> /dev/null; then
        (cd "$work_dir" && shasum -a 256 -c "$checked_file") || {
            print_error "Checksum verification failed - the download may be corrupted or tampered with"
            exit 1
        }
    else
        print_error "Neither sha256sum nor shasum is available - cannot verify the download"
        exit 1
    fi

    print_success "Checksums verified"
}

# Extract a zip file into a target directory, flattening the single top-level directory if present
extract_zip() {
    local zip_file="$1"
    local target_dir="$2"

    if ! command -v unzip &> /dev/null; then
        print_error "unzip is not installed"
        echo "Install it with: sudo apt install unzip (Debian/Ubuntu) or brew install unzip (macOS)"
        exit 1
    fi

    local extract_dir
    extract_dir=$(mktemp -d)
    unzip -q -o "$zip_file" -d "$extract_dir"

    mkdir -p "$target_dir"

    # Flatten the single top-level directory that the release archives contain
    local dir_count file_count
    dir_count=$(find "$extract_dir" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
    file_count=$(find "$extract_dir" -mindepth 1 -maxdepth 1 -type f | wc -l | tr -d ' ')

    if [ "$dir_count" = "1" ] && [ "$file_count" = "0" ]; then
        local inner
        inner=$(find "$extract_dir" -mindepth 1 -maxdepth 1 -type d)
        cp -r "$inner"/* "$target_dir"/
    else
        cp -r "$extract_dir"/* "$target_dir"/
    fi

    rm -rf "$extract_dir"
}

# Resolve the latest release tag from GitHub (best effort)
fetch_latest_version() {
    local response
    if command -v curl &> /dev/null; then
        response=$(curl -sSfL "$GITHUB_LATEST_URL" 2>/dev/null)
    else
        response=$(wget -q -O - "$GITHUB_LATEST_URL" 2>/dev/null)
    fi

    echo "$response" | grep -o '"tag_name"[:]* *"[^"]*"' | head -n 1 | sed -E 's/.*"v?([^"]*)".*/\1/'
}

check_node() {
    if ! command -v node &> /dev/null; then
        print_error "Node.js is not installed"
        echo "Install Node.js 24 or later from https://nodejs.org/"
        exit 1
    fi

    NODE_VERSION=$(node -v | cut -d 'v' -f 2 | cut -d '.' -f 1)
    if [ "$NODE_VERSION" -lt 24 ]; then
        print_error "Node.js 24 or later is required (found v$(node -v | cut -d 'v' -f 2))"
        echo "Upgrade Node.js from https://nodejs.org/"
        exit 1
    fi

    print_success "Node.js v$(node -v | cut -d 'v' -f 2) detected"
}

mikrochat_install() {
    print_info "Installing MikroChat..."

    check_node

    mkdir -p "$INSTALL_DIR"

    local work_dir
    work_dir=$(mktemp -d)
    trap 'rm -rf "$work_dir"' EXIT

    print_info "Downloading latest release from $DOWNLOAD_BASE..."
    download_file "$DOWNLOAD_BASE/mikrochat_api_latest.zip" "$work_dir/mikrochat_api_latest.zip"
    download_file "$DOWNLOAD_BASE/mikrochat_app_latest.zip" "$work_dir/mikrochat_app_latest.zip"
    download_file "$DOWNLOAD_BASE/mikrochat_SHA256SUMS.txt" "$work_dir/mikrochat_SHA256SUMS.txt"

    print_info "Verifying checksums..."
    verify_checksums "$work_dir"

    print_info "Extracting API bundle..."
    rm -rf "$INSTALL_DIR/api"
    extract_zip "$work_dir/mikrochat_api_latest.zip" "$INSTALL_DIR/api"

    print_info "Extracting web app..."
    rm -rf "$INSTALL_DIR/app"
    extract_zip "$work_dir/mikrochat_app_latest.zip" "$INSTALL_DIR/app"

    # Record the installed version (best effort)
    local latest_version
    latest_version=$(fetch_latest_version)
    if [ -n "$latest_version" ]; then
        echo "$latest_version" > "$VERSION_FILE"
    fi

    trap - EXIT
    rm -rf "$work_dir"

    if [ ! -f "$API_FILE" ]; then
        print_error "Installation failed: mikrochat.mjs not found after extraction"
        exit 1
    fi

    echo ""
    if [ -f "$VERSION_FILE" ]; then
        print_success "MikroChat v$(cat "$VERSION_FILE" | tr -d '[:space:]') installed!"
    else
        print_success "MikroChat installed!"
    fi

    echo ""
    print_info "Next: run 'mikrochat init' in your project directory, then 'mikrochat start'"
}

mikrochat_init() {
    if [ ! -d "$INSTALL_DIR" ]; then
        print_error "MikroChat is not installed. Run 'mikrochat install' first."
        exit 1
    fi

    # Create config file
    if [ -f "mikrochat.config.json" ]; then
        print_info "mikrochat.config.json already exists, skipping"
    else
        print_info "Creating mikrochat.config.json..."

        cat > "mikrochat.config.json" << 'CONFIGEOF'
{
  "auth": {
    "authMode": "dev",
    "jwtSecret": "CHANGE-ME-use-a-random-string-at-least-32-characters",
    "appUrl": "http://127.0.0.1:8000",
    "isInviteRequired": false
  },
  "chat": {
    "initialUser": {
      "userName": "admin",
      "email": "admin@yourdomain.com"
    }
  },
  "server": {
    "allowedDomains": ["*"]
  }
}
CONFIGEOF

        print_success "mikrochat.config.json created"
        print_info "Edit it to set your JWT secret and initial user"
        print_info "Add an 'email' block if using magic-link auth or features like password reset"
    fi

    # Copy web app files
    if [ -d "$APP_DIR" ]; then
        if [ -d "./app" ]; then
            print_info "Web app directory ./app/ already exists, skipping"
            print_info "To update: remove ./app/ and run 'mikrochat init' again"
        else
            cp -r "$APP_DIR" "./app"
            print_success "Web app files copied to ./app/"
            print_info "Point your web server (nginx, caddy, etc.) at this directory"
        fi
    fi

    echo ""
    print_info "Ready! Run 'mikrochat start' to start the API server"
    echo ""
}

mikrochat_start() {
    if [ ! -f "$API_FILE" ]; then
        print_error "MikroChat is not installed. Run 'mikrochat install' first."
        exit 1
    fi

    check_node

    print_info "Starting MikroChat..."
    echo ""

    node "$API_FILE" "$@"
}

mikrochat_upgrade() {
    print_info "Checking for updates..."

    if [ ! -d "$INSTALL_DIR" ]; then
        print_error "MikroChat is not installed. Run 'mikrochat install' first."
        exit 1
    fi

    CURRENT_VERSION=""
    if [ -f "$VERSION_FILE" ]; then
        CURRENT_VERSION=$(cat "$VERSION_FILE" | tr -d '[:space:]')
        print_info "Current version: v$CURRENT_VERSION"
    fi

    # Check latest version from GitHub releases
    LATEST_VERSION=$(fetch_latest_version)

    if [ -n "$LATEST_VERSION" ]; then
        print_info "Latest version: v$LATEST_VERSION"

        if [ "$CURRENT_VERSION" = "$LATEST_VERSION" ]; then
            print_success "Already up to date!"
            return
        fi

        print_info "Upgrading to v$LATEST_VERSION..."
    else
        print_info "Could not check remote version, reinstalling latest..."
    fi

    mikrochat_install
}

mikrochat_version() {
    if [ -f "$VERSION_FILE" ]; then
        echo "MikroChat v$(cat "$VERSION_FILE" | tr -d '[:space:]')"
    else
        print_error "MikroChat is not installed"
        exit 1
    fi
}

mikrochat_uninstall() {
    print_info "Uninstalling MikroChat..."

    if [ -d "$INSTALL_DIR" ]; then
        rm -rf "$INSTALL_DIR"
        print_success "MikroChat installation removed"
    else
        print_info "MikroChat installation not found"
    fi

    if [ -f "$HOME/.local/bin/mikrochat" ]; then
        rm "$HOME/.local/bin/mikrochat"
        print_success "MikroChat CLI removed"
    fi

    print_success "MikroChat has been uninstalled"
    echo ""
    print_info "Your mikrochat.config.json and mikrochat_db/ data were not removed"
    print_info "Run 'hash -r' or restart your shell to clear the command cache"
}

mikrochat_docs() {
    DOCS_URL="https://mikrosuite.com/chat/docs"

    if command -v xdg-open &> /dev/null; then
        xdg-open "$DOCS_URL"
    elif command -v open &> /dev/null; then
        open "$DOCS_URL"
    elif command -v start &> /dev/null; then
        start "$DOCS_URL"
    else
        echo "Visit: $DOCS_URL"
    fi
}

case "$1" in
    install)
        mikrochat_install
        ;;
    init)
        mikrochat_init
        ;;
    start)
        shift
        mikrochat_start "$@"
        ;;
    upgrade)
        mikrochat_upgrade
        ;;
    version|--version|-v)
        mikrochat_version
        ;;
    uninstall)
        mikrochat_uninstall
        ;;
    docs)
        mikrochat_docs
        ;;
    *)
        echo "MikroChat CLI"
        if [ -f "$VERSION_FILE" ]; then
            echo "Version: v$(cat "$VERSION_FILE" | tr -d '[:space:]')"
        fi
        echo ""
        echo "Usage: mikrochat <command>"
        echo ""
        echo "Commands:"
        echo "  install      Download and install MikroChat"
        echo "  init         Create config file and copy web app to current directory"
        echo "  start        Start the MikroChat API server"
        echo "  upgrade      Upgrade to the latest version"
        echo "  version      Show installed version"
        echo "  uninstall    Remove MikroChat from your system"
        echo "  docs         Open documentation"
        echo ""
        ;;
esac
EOF

    chmod +x "$BIN_DIR/mikrochat"

    print_success "MikroChat CLI installed to $BIN_DIR/mikrochat"
}

# Main
print_info "Installing MikroChat CLI (v$MIKROCHAT_CLI_VERSION)..."
echo ""

create_cli

# Check if ~/.local/bin is in PATH
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
    echo ""
    print_info "Add this to your shell profile (~/.bashrc, ~/.zshrc, etc.):"
    echo ""
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    echo ""
    print_info "Updating PATH for this session..."
    export PATH="$BIN_DIR:$PATH"
fi

echo ""
print_success "Done!"
echo ""
print_info "Quick start:"
echo ""
echo "  mikrochat install            # Download MikroChat"
echo "  mkdir my-chat && cd my-chat"
echo "  mikrochat init               # Create config + copy web app"
echo "  mikrochat start              # Start the API server"
echo ""
