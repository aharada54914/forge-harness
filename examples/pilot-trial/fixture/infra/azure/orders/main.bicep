targetScope = 'resourceGroup'
param location string = resourceGroup().location
resource topic 'Microsoft.EventGrid/topics@2022-06-15' = {
  name: 'order-events-${uniqueString(resourceGroup().id)}'
  location: location
}
