package tw.edu.fju.trafficsafety.update;

final class ReleaseCheck {
    private ReleaseCheck() {}

    static boolean matches(Object selected, String selectedHash, long published, String publishedHash) {
        // Android JSON 會把較小的版本碼讀成 Integer，較大的才是 Long。
        if (!(selected instanceof Integer || selected instanceof Long)) return false;
        return published > 0 && ((Number) selected).longValue() == published
                && selectedHash != null && selectedHash.equalsIgnoreCase(publishedHash);
    }
}
