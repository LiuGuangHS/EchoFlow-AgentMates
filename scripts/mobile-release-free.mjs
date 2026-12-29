const { EXPO_PROJECT_ID, EXPO_OWNER, EXPO_TOKEN } = process.env
if (!EXPO_PROJECT_ID || !EXPO_OWNER || !EXPO_TOKEN) process.exit(1)
try {
  const response = await fetch('https://api.expo.dev/graphql', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + EXPO_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: 'query Delivery($id: String!) { app { byId(appId: $id) { ownerAccount { name subscription { planId } } } } }',
      variables: { id: EXPO_PROJECT_ID },
    }),
  })
  const result = await response.json()
  const account = result.data?.app?.byId?.ownerAccount
  if (!response.ok || result.errors?.length ||
      account?.name !== EXPO_OWNER || account.subscription?.planId !== 'price_free') process.exit(1)
} catch {
  process.exit(1)
}
