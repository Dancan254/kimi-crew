package dev.kimicrew.fixtures.urlshortener;

import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class ShortCodeGenerator {
    private final AtomicLong sequence = new AtomicLong(1);
    private final CyclicBarrier raceWindow;

    public ShortCodeGenerator(@Value("${url-shortener.race-window:false}") boolean raceWindowEnabled) {
        this.raceWindow = raceWindowEnabled ? new CyclicBarrier(2) : null;
    }

    public String nextCode() {
        long next = sequence.get();
        awaitRaceWindow();
        sequence.set(next + 1);
        return encode(next);
    }

    private void awaitRaceWindow() {
        if (raceWindow == null) {
            return;
        }
        try {
            raceWindow.await();
        } catch (Exception exception) {
            throw new IllegalStateException("Race window interrupted", exception);
        }
    }

    private String encode(long value) {
        return Long.toString(value, 36);
    }
}
