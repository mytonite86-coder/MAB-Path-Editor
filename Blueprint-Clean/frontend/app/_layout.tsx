import { Stack } from 'expo-router';
import { AuthProvider } from '../context/AuthContext';
import { ClassroomProvider } from '../context/ClassroomContext';
import React from 'react';
import { LanguageProvider } from '../context/LanguageContext';

export default function RootLayout() {
  return (
    <LanguageProvider>
    <AuthProvider>
      <ClassroomProvider>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="auth" />
        <Stack.Screen name="path" />
        <Stack.Screen name="upgrade" />
      </Stack>
      </ClassroomProvider>
    </AuthProvider>
    </LanguageProvider>
  );
}

