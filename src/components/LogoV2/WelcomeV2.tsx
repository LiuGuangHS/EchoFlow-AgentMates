import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import React from 'react'
import { Box, Text, useTheme } from 'src/ink.js'
import { AgentMatesMark } from './AgentMatesMark.js'

const WELCOME_V2_WIDTH = 58

export function WelcomeV2(): React.ReactNode {
  const [theme] = useTheme()

  return (
    <Box width="100%" maxWidth={WELCOME_V2_WIDTH} flexDirection="column">
      <Box flexWrap="wrap" columnGap={1}>
        <Text color="permission">Welcome to</Text>
        <Text color="permission">{PRODUCT_NAME}</Text>
        <Text dimColor>v{MACRO.VERSION}</Text>
      </Box>
      <WelcomeArtwork isLightTheme={isLightTheme(theme)} />
    </Box>
  )
}

function WelcomeArtwork({ isLightTheme }: { isLightTheme: boolean }): React.ReactNode {
  return (
    <Box
      width="100%"
      height={isLightTheme ? 10 : 11}
      justifyContent="center"
      alignItems="center"
    >
      <AgentMatesMark />
    </Box>
  )
}

function isLightTheme(theme: string): boolean {
  return ['light', 'light-daltonized', 'light-ansi'].includes(theme)
}
