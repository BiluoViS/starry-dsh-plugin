// Only the published CLI belongs here. A local workspace build is a separate test input.
export const releaseInputs = {
  plugin: '1.0.0',
  host: '0.3.0-rc.3',
  // Projection of starry/tools/release-sources-v1.json; regenerate from the App lock.
  sourceRevisions: {
    starry_domain_entities: '20e201622eb978690c6db799036cde81c8b87876',
    starry_character_card_codec: 'c3712e2ef19e1397fe247ce0b7deb6af7a4c51a5',
    starry_injection_service: 'fac1bd0a640c04a70197dbfedcda052e8f1cfec8',
    'starry-cli': '7df7bd07ae39c71cc09773119148b40a5cb9e2ce',
  },
  compiler: '669ebd19cf5d6c082be3e2f3b8555ea3a08a03c6',
  compilerBuild: '48aa71f432b80f0a',
  cli: 'v1.2.0',
  cliCommit: 'fa1cfc13f758b6fe3dc888ed9fac32c1ead59ae2',
  archives: {
    'darwin-amd64': 'dab1fd12fdea4c1f73dae61a720110309dba80a204891208501b2ff6d24ceb9c',
    'darwin-arm64': 'f1ba82ec1fe17822d9502bfdbedae82193ab9cac9295ef54ba62f40e0ab46ef3',
    'linux-amd64': '4ea98dc8a9e4eda2a90bef10ab72b110cea6e33dac40e781590f0d27104f6ea7',
    'linux-arm64': '006a119ecb6a30d9de5091778bf78ad558d574282e9d60a0b060a6a81b58164c',
    'windows-amd64': '0c68b1014dee62b17f1ff2c7658222effacfa8b506d4a3fa17db8a1c80267cf8',
    'windows-arm64': 'e2e110401d3cb6134f9f41596fd90c963fbffea73c6cead2346ad3c73cbc8c94',
  },
} as const;
