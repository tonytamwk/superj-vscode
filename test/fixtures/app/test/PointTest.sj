// UNIT
package app;

public class PointTest {
    @Test
    static void distIsZero() {
        Point p = new Point(1, 1);
        int d = p.dist2(p);
        assert d == 0;
    }
}
