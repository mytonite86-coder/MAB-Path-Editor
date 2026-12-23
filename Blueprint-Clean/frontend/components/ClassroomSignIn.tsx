import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '../context/LanguageContext';
import { useClassroom } from '../context/ClassroomContext';

export default function ClassroomSignIn({ onActivated }: { onActivated: () => void }) {
  const { activate } = useClassroom();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [seat, setSeat] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    const number = Number(seat);
    if (!/^\d+$/.test(seat.trim()) || !Number.isSafeInteger(number) || number < 1 || !code.trim()) {
      setError('Enter the license code and a positive seat number.');
      return;
    }
    setPending(true);
    setError('');
    try {
      await activate(code, number);
      setCode('');
      onActivated();
    } catch (err) {
      setError(err instanceof Error && err.name !== 'AbortError' ? err.message
        : 'Connection interrupted. Retry the same code and seat.');
    } finally {
      setPending(false);
    }
  };
  return <View style={styles.panel}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.button}>
      <Text style={styles.label}>Corporate / Classroom seat</Text>
    </Pressable>
    {open && <>
      <Text style={styles.label}>Multi-seat license code</Text>
      <TextInput accessibilityLabel="Multi-seat license code" style={styles.input} value={code} onChangeText={setCode}
        maxLength={64} secureTextEntry autoCorrect={false} autoCapitalize="characters" />
      <Text style={styles.label}>Seat number</Text>
      <TextInput accessibilityLabel="Seat number" style={styles.input} value={seat} onChangeText={setSeat}
        keyboardType="number-pad" maxLength={5} />
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: pending }} disabled={pending} onPress={submit} style={styles.button}>
        <Text style={styles.label}>{pending ? 'Activating seat…' : 'Activate seat'}</Text>
      </Pressable>
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    </>}
  </View>;
}

const styles = StyleSheet.create({
  panel: { gap: 8, borderWidth: 1, borderColor: '#365F7E', borderRadius: 12, padding: 12 },
  button: { minHeight: 44, padding: 10, backgroundColor: '#173755', borderRadius: 8, justifyContent: 'center' },
  label: { color: '#EAF4FF', fontWeight: '600' },
  input: { minHeight: 44, backgroundColor: '#202A36', color: '#fff', borderRadius: 8, paddingHorizontal: 10 },
  error: { color: '#FFB8BC' },
});
