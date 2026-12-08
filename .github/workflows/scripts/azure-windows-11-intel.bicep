param prefix string
param owner string
param shutdownUtc string
@secure()
param adminPassword string

var location = resourceGroup().location
var tags = { 'forge-intel-ci': owner }
var subnetName = 'guest'

resource firewall 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: prefix
  location: location
  tags: tags
  properties: {
    securityRules: [
      {
        name: 'DenyInbound'
        properties: {
          access: 'Deny'
          direction: 'Inbound'
          priority: 100
          protocol: '*'
          sourceAddressPrefix: '*'
          destinationAddressPrefix: '*'
          sourcePortRange: '*'
          destinationPortRange: '*'
        }
      }
    ]
  }
}

resource network 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: prefix
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: [ '10.218.0.0/24' ] }
    subnets: [
      {
        name: subnetName
        properties: {
          addressPrefix: '10.218.0.0/24'
          networkSecurityGroup: { id: firewall.id }
          defaultOutboundAccess: false
        }
      }
    ]
  }
}

// Explicit outbound connectivity for GitHub, Node and npm. The NSG denies inbound connections.
resource outboundIp 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: prefix
  location: location
  tags: tags
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}

resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: prefix
  location: location
  tags: tags
  properties: {
    ipConfigurations: [
      {
        name: 'guest'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: { id: '${network.id}/subnets/${subnetName}' }
          publicIPAddress: { id: outboundIp.id }
        }
      }
    ]
  }
}

resource guest 'Microsoft.Compute/virtualMachines@2024-11-01' = {
  name: prefix
  location: location
  tags: tags
  properties: {
    hardwareProfile: { vmSize: 'Standard_D4s_v5' }
    licenseType: 'Windows_Client'
    securityProfile: {
      securityType: 'TrustedLaunch'
      uefiSettings: {
        secureBootEnabled: true
        vTpmEnabled: true
      }
    }
    osProfile: {
      computerName: prefix
      adminUsername: 'ci${prefix}'
      adminPassword: adminPassword
      windowsConfiguration: { provisionVMAgent: true }
    }
    storageProfile: {
      imageReference: {
        publisher: 'MicrosoftWindowsDesktop'
        offer: 'windows-11'
        sku: 'win11-25h2-ent'
        version: 'latest'
      }
      osDisk: {
        name: '${prefix}-os'
        createOption: 'FromImage'
        managedDisk: { storageAccountType: 'StandardSSD_LRS' }
        deleteOption: 'Delete'
      }
    }
    networkProfile: {
      networkInterfaces: [ { id: nic.id } ]
    }
  }
}

resource fallbackShutdown 'Microsoft.DevTestLab/schedules@2018-09-15' = {
  name: 'shutdown-computevm-${guest.name}'
  location: location
  tags: tags
  properties: {
    status: 'Enabled'
    taskType: 'ComputeVmShutdownTask'
    dailyRecurrence: { time: shutdownUtc }
    timeZoneId: 'UTC'
    targetResourceId: guest.id
    notificationSettings: { status: 'Disabled' }
  }
}
