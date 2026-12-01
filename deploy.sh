#!/usr/bin/env bash
# One-command deploy to Azure.
# Needs: Azure CLI (az login done), Node.js 18+ (for the SWA CLI).
# Usage: ./deploy.sh <resource-group> [region] [--openai]
set -euo pipefail

RG="${1:?Usage: ./deploy.sh <resource-group> [region] [--openai]}"
REGION="${2:-eastus2}"
OPENAI=false
[[ "${3:-}" == "--openai" || "${2:-}" == "--openai" ]] && OPENAI=true
[[ "$REGION" == "--openai" ]] && REGION=eastus2

echo "1/3 Creating resource group $RG in $REGION"
az group create --name "$RG" --location "$REGION" --output none

echo "2/3 Deploying infrastructure (OpenAI: $OPENAI)"
OUT=$(az deployment group create \
  --resource-group "$RG" \
  --template-file infra/main.bicep \
  --parameters infra/main.parameters.json \
  --parameters deployOpenAI=$OPENAI \
  --query properties.outputs -o json)
SWA_NAME=$(echo "$OUT" | python3 -c "import sys,json;print(json.load(sys.stdin)['staticWebAppName']['value'])")
URL=$(echo "$OUT" | python3 -c "import sys,json;print(json.load(sys.stdin)['url']['value'])")

echo "3/3 Uploading the app"
TOKEN=$(az staticwebapp secrets list --name "$SWA_NAME" --resource-group "$RG" --query properties.apiKey -o tsv)
npx --yes @azure/static-web-apps-cli@2 deploy ./frontend \
  --api-location ./api \
  --api-language python \
  --api-version 3.11 \
  --deployment-token "$TOKEN" \
  --env production

echo ""
echo "Done. Open: $URL"
echo "For GitHub auto-deploys, add this as repo secret AZURE_STATIC_WEB_APPS_API_TOKEN:"
echo "  az staticwebapp secrets list --name $SWA_NAME --resource-group $RG --query properties.apiKey -o tsv"
