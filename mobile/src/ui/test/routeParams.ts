/** Exercise Expo Router's actual push and setParams paths inside an isolated phoneScreen. */
export const expoNavigation = `
  const routeParams = (() => {
    const { getStateFromPath } = require('expo-router/build/fork/getStateFromPath')
    const { BaseRouter } = require('expo-router/build/react-navigation/routers/BaseRouter')
    const actions = require('expo-router/build/react-navigation/routers/CommonActions')
    let stack
    const NavigationRouteContext = {}
    mock.module('expo-router/build/react-navigation/core/NavigationProvider', () => ({ NavigationRouteContext }))
    const use = context => context === NavigationRouteContext ? { params: route } : route
    const hooks = require('react')
    mock.module('react', () => ({ ...hooks, use, default: { ...React, use } }))
    mock.module('expo-router/build/Route', () => ({ LocalRouteParamsContext: {} }))
    mock.module('expo-router/build/link/preview/PreviewRouteContext', () => ({ usePreviewInfo: () => ({}) }))
    const { useLocalSearchParams } = require('expo-router/build/hooks/useLocalSearchParams')
    const { useRoute } = require('expo-router/build/react-navigation/core/useRoute')
    const router = require('expo-router')
    mock.module('expo-router', () => ({ ...router, useLocalSearchParams, useRoute }))
    // Pages read the raw navigation state through the actual Expo hooks.
    const current = {
      setParams(params) {
        stack = BaseRouter().getStateForAction(stack, actions.setParams(params), {}).state
        Object.assign(route, stack.routes[stack.index].params)
      },
    }
    mock.module('expo-router/build/global-state/navigationRef', () => ({ navigationRef: { current } }))
    const { createImperativeRouter } = require('expo-router/build/global-state/router')
    const expo = createImperativeRouter(action => {
      const screens = { file: 'file', diff: 'diff', new: 'new' }
      stack = { index: 0, ...getStateFromPath(action.payload.href, { screens }) }
    })
    require('expo-router').router.setParams = expo.setParams
    return target => {
      expo.push(target)
      assert.equal('/' + stack.routes[stack.index].name, target.pathname)
      return stack.routes[stack.index].params
    }
  })()
`
