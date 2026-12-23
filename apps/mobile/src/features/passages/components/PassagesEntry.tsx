import { useEffect, useRef, useState, type ComponentProps } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import * as Sentry from "@sentry/react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { fetchPassageAnswerResetCutoff, resetPassageAnswers } from "../api/passages-api";
import { readingSession } from "../reading-session";
import { PassagesFlow } from "./PassagesFlow";

type Props = ComponentProps<typeof PassagesFlow> & { firebaseUid: string };

/** Eski cevaplar ekranda görünmeden giriş kararı tamamlanır. Seviye değişimi bu sınırı yeniden çalıştırmaz. */
export function PassagesEntry({ firebaseUid, userId, onBack, ...props }: Props) {
  const insets = useSafeAreaInsets();
  const enteredAt = useRef(Date.now()).current;
  const [state, setState] = useState<"loading" | "error" | "ready">("loading");
  const [attempt, setAttempt] = useState(0);
  const entry = useRef<Promise<void> | null>(null);

  useEffect(() => {
    let active = true;
    const pending = readingSession.enter(userId, enteredAt, {
      getCutoff: () => fetchPassageAnswerResetCutoff(firebaseUid),
      reset: (before) => resetPassageAnswers(firebaseUid, before),
    });
    entry.current = pending;
    void pending.then(
      () => { if (active) setState("ready"); },
      (error: unknown) => {
        Sentry.captureException(error);
        if (active) setState("error");
      },
    );
    return () => { active = false; };
  }, [attempt, userId, firebaseUid, enteredAt]);

  const goBack = () => {
    if (entry.current !== null) {
      void readingSession.leave(userId, Date.now(), entry.current).catch((error: unknown) => Sentry.captureException(error));
    }
    onBack();
  };

  if (state === "ready") {
    return <PassagesFlow {...props} userId={userId} onBack={goBack} />;
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top + 12 }]}>
      <Pressable accessibilityRole="button" onPress={goBack} style={styles.back}>
        <Text style={styles.backText}>‹ Keşfet</Text>
      </Pressable>
      <View style={styles.center}>
        {state === "loading" ? <ActivityIndicator color="#fff" accessibilityLabel="Okuma hazırlanıyor" /> : (
          <>
            <Text style={styles.message}>Okuma hazırlanamadı. İnternet bağlantını kontrol edip tekrar dene.</Text>
            <Pressable accessibilityRole="button" style={styles.retry} onPress={() => {
              setState("loading");
              setAttempt((value) => value + 1);
            }}>
              <Text style={styles.backText}>Tekrar dene</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  back: { alignSelf: "flex-start", padding: 12 },
  backText: { color: "#fff", fontSize: 15, fontWeight: "600" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 24 },
  message: { color: "#fff", textAlign: "center" },
  retry: { marginTop: 16, borderWidth: 1, borderColor: "#fff", borderRadius: 10, padding: 12 },
});
