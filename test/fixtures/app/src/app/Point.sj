package app;

// doc: A 2D point.
public class Point {
    int x;
    int y;

    public Point(int x, int y) { this.x = x; this.y = y; }

    public int dist2(Point o) {
        int dx = x - o.x;
        int dy = y - o.y;
        return dx * dx + dy * dy;
    }
}
