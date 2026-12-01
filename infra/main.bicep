// Cost Benefit Analyzer: Azure infrastructure
// Creates: Static Web App (frontend + managed Python Functions API),
//          Storage account (Table storage for saved analyses),
//          optional Azure OpenAI account + model deployment (executive summaries).

@description('Short name used to build resource names. Lowercase letters and numbers.')
@minLength(3)
@maxLength(12)
param appName string = 'cbatool'

@description('Region for Storage and Azure OpenAI.')
param location string = resourceGroup().location

@description('Region for the Static Web App (only some regions support it).')
@allowed([ 'westus2', 'centralus', 'eastus2', 'westeurope', 'eastasia' ])
param swaLocation string = 'eastus2'

@description('Free is fine to start. Standard adds custom auth and an SLA.')
@allowed([ 'Free', 'Standard' ])
param swaSku string = 'Free'

@description('Turn on Azure OpenAI for written executive summaries.')
param deployOpenAI bool = false

@description('Azure OpenAI chat model to deploy.')
param openAIModel string = 'gpt-4o-mini'
param openAIModelVersion string = '2024-07-18'

@description('Thousands of tokens per minute for the model deployment.')
param openAICapacity int = 10

var suffix = uniqueString(resourceGroup().id)
var storageName = take('${appName}${suffix}', 24)

resource storage 'Microsoft.Storage/storageAccounts@2023-01-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2023-01-01' = {
  parent: storage
  name: 'default'
}

resource table 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-01-01' = {
  parent: tableService
  name: 'analyses'
}

resource openai 'Microsoft.CognitiveServices/accounts@2023-05-01' = if (deployOpenAI) {
  name: '${appName}-aoai-${suffix}'
  location: location
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: {
    customSubDomainName: '${appName}-aoai-${suffix}'
    publicNetworkAccess: 'Enabled'
  }
}

resource openaiDeployment 'Microsoft.CognitiveServices/accounts/deployments@2023-05-01' = if (deployOpenAI) {
  parent: openai
  name: openAIModel
  sku: { name: 'GlobalStandard', capacity: openAICapacity }
  properties: {
    model: { format: 'OpenAI', name: openAIModel, version: openAIModelVersion }
  }
}

resource swa 'Microsoft.Web/staticSites@2023-01-01' = {
  name: '${appName}-web-${suffix}'
  location: swaLocation
  sku: { name: swaSku, tier: swaSku }
  properties: {
    stagingEnvironmentPolicy: 'Enabled'
    allowConfigFileUpdates: true
  }
}

var storageConn = 'DefaultEndpointsProtocol=https;AccountName=${storage.name};AccountKey=${storage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'

resource swaSettings 'Microsoft.Web/staticSites/config@2023-01-01' = {
  parent: swa
  name: 'appsettings'
  properties: union({
    STORAGE_CONNECTION_STRING: storageConn
    CBA_TABLE_NAME: 'analyses'
  }, deployOpenAI ? {
    AZURE_OPENAI_ENDPOINT: openai.properties.endpoint
    AZURE_OPENAI_API_KEY: openai.listKeys().key1
    AZURE_OPENAI_DEPLOYMENT: openAIModel
  } : {})
}

output staticWebAppName string = swa.name
output url string = 'https://${swa.properties.defaultHostname}'
output storageAccount string = storage.name
output openAIEnabled bool = deployOpenAI
