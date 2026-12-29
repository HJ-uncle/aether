// Direct source execution and non-Windows builds use the pinned repository fixtures.
// Windows builds embed freshly compiled digests (after signing, when requested).
export const DEFAULT_PACKAGED_COMMAND_SUPERVISOR_SHA256: string = '26f1c1ccecd094761f3e196fb49773b682687cce270c67af60ef5700b5dff15b'
export const DEFAULT_PACKAGED_SANDBOX_RUNNER_SHA256: string = '918e69a4ca092ae59fb65603ce5acb7bc2a7aee03747dabd906cd46870bc14a7'
export const DEFAULT_PACKAGED_DESKTOP_CUA_SHA256: string = '1e462a9f40c166e24e1a60e08cf5c1bc49daac214313be5892377e072d752afa'
