import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import { Text as NativeText, TextInput as NativeTextInput, View, Pressable, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { languages, languageNames, isLanguage, translate, type Language } from '../utils/localization';

const key = 'mab-interface-language-v1';
const LanguageContext = createContext<{ language: Language; selectLanguage: (language: Language) => void }>({
  language: 'en', selectLanguage: () => {},
});
export const useLanguage = () => {
  const context = useContext(LanguageContext);
  return { ...context, t: (message: string, ...values: (string | number)[]) => translate(context.language, message, ...values) };
};
export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguage] = useState<Language>('en');
  const selected = useRef(false);
  useEffect(() => {
    let live = true;
    AsyncStorage.getItem(key).then(value => {
      if (live && !selected.current && isLanguage(value)) setLanguage(value);
    }).catch(() => {});
    return () => { live = false; };
  }, []);
  const selectLanguage = (next: Language) => {
    selected.current = true;
    setLanguage(next);
    AsyncStorage.setItem(key, next).catch(() => {});
  };
  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.lang = language;
  }, [language]);
  return <LanguageContext.Provider value={{ language, selectLanguage }}>{children}</LanguageContext.Provider>;
}
// Exact phrase lookup only. Dynamic messages use explicit translate() templates.
// Raw program text uses NativeText rather than this presentation component.
export function Text({ children, accessibilityLabel, ...props }: React.ComponentProps<typeof NativeText>) {
  const { t } = useLanguage();
  return <NativeText {...props} accessibilityLabel={accessibilityLabel ? t(accessibilityLabel) : undefined}>
    {typeof children === 'string' ? t(children) : children}
  </NativeText>;
}
export function TextInput({ placeholder, accessibilityLabel, ...props }: React.ComponentProps<typeof NativeTextInput>) {
  const { t } = useLanguage();
  return <NativeTextInput {...props} placeholder={placeholder ? t(placeholder) : undefined}
    accessibilityLabel={accessibilityLabel ? t(accessibilityLabel) : undefined} />;
}
export function LanguageSelector() {
  const { language, selectLanguage, t } = useLanguage();
  return <View style={styles.panel} testID="language-selector">
    <NativeText style={styles.label}>{t('Language')}</NativeText>
    <View style={styles.row}>
      {languages.map(code => <Pressable key={code} testID={'language-' + code} accessibilityRole="radio"
        accessibilityLabel={languageNames[code]} accessibilityState={{ checked: language === code }}
        onPress={() => selectLanguage(code)} style={[styles.button, language === code && styles.selected]}>
        <NativeText style={styles.label}>{languageNames[code]}</NativeText>
      </Pressable>)}
    </View>
  </View>;
}
const styles = StyleSheet.create({
  panel: { alignSelf: 'stretch', gap: 6, marginBottom: 10 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  button: { minHeight: 44, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: '#365F7E', backgroundColor: '#142536' },
  selected: { borderColor: '#64B5FF', backgroundColor: '#075985' },
  label: { color: '#EAF4FF', fontSize: 14, fontWeight: '600' },
});
