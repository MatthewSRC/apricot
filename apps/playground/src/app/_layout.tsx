import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";

export { ErrorBoundary } from "expo-router";

export default function Layout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: "#0b0f17" },
          headerTintColor: "#f1f5f9",
          contentStyle: { backgroundColor: "#0b0f17" },
          // On iOS 26 a drag to the right anywhere goes back, also one that turns a scene. The edge still does.
          fullScreenGestureEnabled: false,
        }}
      >
        <Stack.Screen name="index" options={{ title: "Apricot playground" }} />
      </Stack>
    </GestureHandlerRootView>
  );
}
