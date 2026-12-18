#!/bin/bash

# Ensure we switch to the directory where this script is located
cd "$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )" || exit 1


echo "========================================================"
echo "       VA MEDICAL EVIDENCE PROCESSING PLATFORM"
echo "========================================================"
echo ""

# Check for Node.js
if ! command -v node &> /dev/null
then
    echo "[ERROR] Node.js is not installed!"
    echo "Opening your web browser so you can download it..."
    echo ""
    
    # Automatically open the browser to the Node.js download page
    if command -v open &> /dev/null;
    then 
        open https://nodejs.org/dist/v24.16.0/node-v24.16.0.pkg
    elif command -v xdg-open &> /dev/null;
    then 
        xdg-open https://nodejs.org/dist/v24.16.0/node-v24.16.0.pkg &> /dev/null &
    fi

    read -p "Press Enter to exit. After installing Node.js, run this script again!"
    exit 1
fi

# Check if an instance for this directory is already running on ports 5001..5020
if command -v curl &> /dev/null; then
    APP_ROOT="$(pwd -P)"
    for p in {5001..5020}; do
        if health_json="$(curl -fsS --connect-timeout 1 --max-time 1 "http://127.0.0.1:$p/api/health" 2>/dev/null)"; then
            if node -e 'try { const d = JSON.parse(process.argv[1]); process.exit(d && d.app === "va-evidence-monolith" && (d.appRoot === process.argv[2] || d.appRoot === process.argv[3]) ? 0 : 1); } catch (e) { process.exit(1); }' "$health_json" "$APP_ROOT" "$PWD" 2>/dev/null; then
                if command -v open &> /dev/null; then
                    open "http://localhost:$p"
                elif command -v xdg-open &> /dev/null; then
                    xdg-open "http://localhost:$p" &> /dev/null &
                fi
                echo "Reopened existing instance at http://localhost:$p — you can close this window."
                exit 0
            fi
        fi
    done
fi

echo "Installing dependencies (this may take a minute the first time)..."
npm install --silent

echo ""
echo "Booting up the platform..."
echo "DO NOT CLOSE THIS TERMINAL while using the app!"
echo ""

export PORT=5001
export OPEN_BROWSER=1
exec node backend/app.js