package tw.edu.fju.trafficsafety.update;

import org.junit.Test;
import static org.junit.Assert.*;

public class ReleaseCheckTest {
    @Test public void androidJsonNumbers() {
        assertTrue(ReleaseCheck.matches(217, "aa", 217L, "AA"));
        assertTrue(ReleaseCheck.matches(218L, "BB", 218, "bb"));
    }
    @Test public void rejectChangesBetweenCheckAndInstall() {
        assertFalse(ReleaseCheck.matches(217, "aa", 218, "aa"));
        assertFalse(ReleaseCheck.matches(218, "aa", 218, "bb"));
    }
    @Test public void rejectInvalidInput() {
        for (Object code : new Object[]{null, "218", 218.5, 0, -1}) {
            assertFalse(ReleaseCheck.matches(code, "aa", 218, "aa"));
        }
        assertFalse(ReleaseCheck.matches(218, null, 218, "aa"));
    }
}
